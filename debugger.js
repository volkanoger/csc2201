// Debugger page (python-editor-debugger.html): breakpoints, stepping, variables,
// watch expressions and the call stack. debugger-app.js does everything else (files, console,
// running Python) and calls the functions returned by createDebugger().
//
// How a stop works: debugger-worker.js traces the program; when it stops it sends a 'paused'
// message with a snapshot of the stack and the variables, then waits. We answer with
// the next command through the same Service Worker channel that input() uses.
// While it runs freely it asks about every 0.2 s ('pollRequest') whether Pause was
// pressed or the breakpoints / watches changed; we answer at once.

const $ = (id) => document.getElementById(id);

const REASONS = {
  entry: 'Paused on the first line',
  step: 'Paused',
  breakpoint: 'Paused at a breakpoint',
  pause: 'Paused',
  exception: 'Stopped on an error',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function createDebugger(ctx) {
  const { state } = ctx;

  let breakpoints = loadJson('breakpoints', {}, (v) => v && typeof v === 'object' && !Array.isArray(v));
  let watches = loadJson('watches', [], Array.isArray).filter((w) => typeof w === 'string');

  let session = null;       // {pausedId, pauseSeq, sent} while a debug run is going
  let snap = null;          // the last snapshot from Python (kept after an error)
  let finished = false;     // the last debug run ended without an error
  let selected = 0;         // index of the frame shown in Variables
  let previous = null;      // value key -> value text at the previous stop
  let changed = new Set();  // value keys that changed since the previous stop
  const expanded = new Set();

  function loadJson(key, fallback, valid) {
    try {
      const value = JSON.parse(ctx.lsGet(key));
      return valid(value) ? value : fallback;
    } catch {
      return fallback;
    }
  }

  // ============================================================
  // Breakpoints and watches
  // ============================================================

  function saveBreakpoints() { ctx.lsSet('breakpoints', JSON.stringify(breakpoints)); }
  function saveWatches() { ctx.lsSet('watches', JSON.stringify(watches)); }

  /** Breakpoints of the files that still exist: {file: [lines]}. */
  function currentBreakpoints() {
    const result = {};
    for (const [file, lines] of Object.entries(breakpoints)) {
      if (state.files.has(file) && lines.length) result[file] = lines;
    }
    return result;
  }

  function setFileBreakpoints(file, lines) {
    if (lines.length) breakpoints[file] = lines;
    else delete breakpoints[file];
    saveBreakpoints(); // a running program hears of it at its next poll
    renderBreakpoints();
  }

  function addWatch(expr) {
    expr = expr.trim();
    if (!expr || watches.includes(expr)) return;
    watches.push(expr);
    watchesChanged();
  }

  function removeWatch(i) {
    watches.splice(i, 1);
    watchesChanged();
  }

  function watchesChanged() {
    saveWatches();
    if (session?.pausedId) refresh(); // else: the running program hears of it at its next poll
    renderWatches();
  }

  // ============================================================
  // Talking to the running program
  // ============================================================

  function controlState() {
    return JSON.stringify({ breakpoints: currentBreakpoints(), watches, pauseSeq: session.pauseSeq });
  }

  /** The running program asks now and then: answer with what changed since it last heard, or ''. */
  function onPollRequest(id) {
    if (!session) {
      ctx.sendInput(id, '');
      return;
    }
    const now = controlState();
    ctx.sendInput(id, now === session.sent ? '' : now);
    session.sent = now;
  }

  /** While paused: the next command. action is continue | over | into | out | refresh. */
  function command(action) {
    if (!session?.pausedId) return false;
    ctx.sendInput(session.pausedId, JSON.stringify({
      action, frame: action === 'refresh' ? selected : 0,
      breakpoints: currentBreakpoints(), watches, pauseSeq: session.pauseSeq,
    }));
    session.sent = controlState();
    session.pausedId = null;
    return true;
  }

  function startDebugging() {
    if (!state.ready || state.running) return;
    if (!state.inputAvailable) {
      ctx.alertBox('The debugger needs the page to be opened through a web server (http or https), not as a file.');
      return;
    }
    const bps = currentBreakpoints();
    const stopOnEntry = !Object.keys(bps).length;
    session = { pausedId: null, pauseSeq: 0, sent: null };
    snap = null;
    finished = false;
    previous = null;
    changed = new Set();
    selected = 0;
    ctx.editor.setDebugLine(null);
    session.sent = controlState();
    if (!ctx.run({ breakpoints: bps, watches, stopOnEntry })) {
      session = null;
      return;
    }
    if (stopOnEntry) ctx.write('No breakpoints set: stopping on the first line.\n', 'info');
    render();
  }

  function resume(action) {
    if (!command(action)) return;
    if (action === 'continue') ctx.editor.setDebugLine(null);
    ctx.setStatus('running', 'Debugging…');
    document.body.classList.add('dbg-running');
    updateButtons();
  }

  function pause() {
    if (!session || session.pausedId) return;
    session.pauseSeq += 1;
  }

  function refresh() {
    if (command('refresh')) updateButtons();
  }

  // ============================================================
  // Messages from debugger-app.js
  // ============================================================

  function onPaused(msg) {
    if (!session) return;
    session.pausedId = msg.id;
    const data = msg.data;
    if (!data.refresh) trackChanges(data);
    snap = data;
    selected = data.selected || 0;
    document.body.classList.remove('dbg-running');
    const top = data.stack[0];
    if (!data.refresh) showFrame(selected);
    if (top) ctx.setStatus('paused', `${REASONS[data.reason] || 'Paused'} · ${top.file} line ${top.line}`);
    render();
    updateButtons();
  }

  function onDone(msg) {
    session = null;
    document.body.classList.remove('dbg-running');
    if (msg.debugState && msg.debugState.stack.length) {
      trackChanges(msg.debugState);
      snap = msg.debugState;
      selected = 0;
      finished = false;
      showFrame(0);
    } else {
      snap = null;
      finished = true;
      ctx.editor.setDebugLine(null);
    }
    render();
    updateButtons();
  }

  function onStopped() {
    session = null;
    snap = null;
    finished = false;
    document.body.classList.remove('dbg-running');
    ctx.editor.setDebugLine(null);
    render();
    updateButtons();
  }

  /** Opens the frame's file and marks its line. */
  function showFrame(i) {
    const frame = snap?.stack[i];
    if (!frame) return;
    if (state.files.has(frame.file) && ctx.editor.currentFile !== frame.file) ctx.openFile(frame.file);
    let kind = 'frame';
    if (i === 0) kind = snap.reason === 'exception' ? 'exception' : 'paused';
    ctx.editor.setDebugLine(frame.file, frame.line, kind);
  }

  function selectFrame(i) {
    if (!snap || i === selected) return;
    selected = i;
    showFrame(i);
    render();
    if (session?.pausedId && watches.length) refresh();
  }

  // ============================================================
  // Changed values (shown highlighted)
  // ============================================================

  function frameKey(data, i) {
    return `F${data.stack.length - i}:${data.stack[i].name}`;
  }

  function flatten(nodes, prefix, out) {
    for (const node of nodes || []) {
      const key = `${prefix}\u0001${node.name}`;
      out.set(key, node.value ?? node.error);
      if (node.children) flatten(node.children, key, out);
    }
  }

  function trackChanges(data) {
    const now = new Map();
    const scopes = new Set();
    data.stack.forEach((frame, i) => {
      if (frame.locals) {
        scopes.add(frameKey(data, i));
        flatten(frame.locals, frameKey(data, i), now);
      }
    });
    for (const [file, nodes] of Object.entries(data.globals)) {
      scopes.add(`G:${file}`);
      flatten(nodes, `G:${file}`, now);
    }
    changed = new Set();
    if (previous) {
      for (const [key, value] of now) {
        const scope = key.slice(0, key.indexOf('\u0001'));
        if (previous.scopes.has(scope) && previous.values.get(key) !== value) changed.add(key);
      }
    }
    previous = { values: now, scopes };
  }

  // ============================================================
  // Rendering
  // ============================================================

  function renderTree(container, nodes, prefix, depth) {
    for (const node of nodes) {
      const key = `${prefix}\u0001${node.name}`;
      const row = el('div', 'var-row');
      row.style.setProperty('--depth', depth);
      const hasKids = node.children && node.children.length > 0;
      const caret = el('span', 'var-caret');
      if (hasKids) {
        const open = expanded.has(key);
        row.classList.add('expandable');
        row.setAttribute('aria-expanded', String(open));
        caret.textContent = '▸';
        row.addEventListener('click', () => {
          if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
          render();
        });
      }
      if (changed.has(key)) row.classList.add('changed');
      row.append(caret, el('span', 'var-name', node.name || '•'));
      if (node.error) {
        row.append(el('span', 'var-value error', node.error));
      } else {
        const value = el('span', 'var-value', node.value);
        value.title = node.value;
        row.append(value, el('span', 'var-type', node.type));
      }
      container.append(row);
      if (hasKids && expanded.has(key)) {
        renderTree(container, node.children, key, depth + 1);
        const more = (node.total || 0) - node.children.length;
        if (more > 0) {
          const row2 = el('div', 'var-row var-more', `… ${more} more`);
          row2.style.setProperty('--depth', depth + 1);
          container.append(row2);
        }
      }
    }
  }

  function scopeBlock(title, nodes, prefix, emptyText) {
    const block = el('div', 'scope');
    block.append(el('div', 'scope-title', title));
    if (!nodes.length) block.append(el('div', 'dbg-empty', emptyText));
    else renderTree(block, nodes, prefix, 0);
    return block;
  }

  function renderVariables() {
    const box = $('dbg-vars');
    box.textContent = '';
    if (!snap) {
      let text = 'Press Debug (F5) to start. The values of your variables appear here when the program stops.';
      if (session) text = 'Running… The variables appear when the program stops at a breakpoint.';
      else if (finished) text = 'The program finished.';
      box.append(el('div', 'dbg-empty', text));
      return;
    }
    if (snap.exception) box.append(el('div', 'dbg-exception', snap.exception));
    const frame = snap.stack[selected];
    if (frame.locals) {
      box.append(scopeBlock(`Local · ${frame.name}()`, frame.locals, frameKey(snap, selected), 'No local variables'));
    }
    box.append(scopeBlock(`Global · ${frame.file}`, snap.globals[frame.file] || [], `G:${frame.file}`, 'No global variables yet'));
  }

  function renderWatches() {
    const list = $('dbg-watch-list');
    list.textContent = '';
    watches.forEach((expr, i) => {
      const result = snap?.watches?.find((w) => w.name === expr);
      const item = el('div', 'watch-item');
      const tree = el('div', 'watch-tree');
      if (result) renderTree(tree, [result], 'W', 0);
      else {
        const row = el('div', 'var-row');
        row.append(el('span', 'var-caret'), el('span', 'var-name', expr), el('span', 'var-value muted', '—'));
        tree.append(row);
      }
      const remove = el('button', 'icon-btn small watch-remove');
      remove.title = `Remove "${expr}"`;
      remove.setAttribute('aria-label', remove.title);
      remove.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
      remove.addEventListener('click', () => removeWatch(i));
      item.append(tree, remove);
      list.append(item);
    });
  }

  function renderStack() {
    const list = $('dbg-stack');
    list.textContent = '';
    if (!snap) {
      list.append(el('li', 'dbg-empty', session ? 'Running…' : 'Not stopped.'));
      return;
    }
    snap.stack.forEach((frame, i) => {
      const li = el('li', 'stack-item' + (i === selected ? ' active' : ''));
      li.tabIndex = 0;
      li.append(el('span', 'stack-name', frame.name === '<module>' ? '(main program)' : `${frame.name}()`),
        el('span', 'stack-where', `${frame.file}:${frame.line}`));
      li.addEventListener('click', () => selectFrame(i));
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter') selectFrame(i); });
      list.append(li);
    });
    if (snap.hiddenFrames > 0) list.append(el('li', 'dbg-empty', `… ${snap.hiddenFrames} more`));
  }

  function renderBreakpoints() {
    const list = $('dbg-bps');
    list.textContent = '';
    const bps = currentBreakpoints();
    const files = Object.keys(bps).sort((a, b) => (a === ctx.MAIN ? -1 : b === ctx.MAIN ? 1 : a.localeCompare(b)));
    $('dbg-bp-clear').disabled = !files.length;
    if (!files.length) {
      list.append(el('li', 'dbg-empty', 'Click a line number to add one.'));
      return;
    }
    for (const file of files) {
      for (const line of bps[file]) {
        const li = el('li', 'bp-item');
        const link = el('button', 'bp-link');
        link.append(el('span', 'bp-dot'), el('span', null, `${file}:${line}`));
        link.title = 'Show this line';
        link.addEventListener('click', () => {
          if (ctx.editor.currentFile !== file) ctx.openFile(file);
          ctx.editor.highlightLine(line);
        });
        const remove = el('button', 'icon-btn small');
        remove.title = 'Remove breakpoint';
        remove.setAttribute('aria-label', remove.title);
        remove.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
        remove.addEventListener('click', () => {
          const lines = bps[file].filter((n) => n !== line);
          ctx.editor.setBreakpoints(file, lines);
          setFileBreakpoints(file, lines);
        });
        li.append(link, remove);
        list.append(li);
      }
    }
  }

  function render() {
    renderVariables();
    renderWatches();
    renderStack();
    renderBreakpoints();
  }

  function updateButtons() {
    const paused = !!session?.pausedId;
    $('debug').disabled = !state.ready || state.running;
    for (const id of ['dbg-continue', 'dbg-over', 'dbg-into', 'dbg-out']) $(id).disabled = !paused;
    $('dbg-pause').disabled = !session || paused;
    document.body.classList.toggle('debugging', !!session);
  }

  // ============================================================
  // Value under the mouse in the editor
  // ============================================================

  function hoverValue(word) {
    if (!snap || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(word)) return null;
    const frame = snap.stack[selected];
    const file = ctx.editor.currentFile;
    const scopes = [];
    if (file === frame.file && frame.locals) scopes.push(frame.locals);
    if (snap.globals[file]) scopes.push(snap.globals[file]);
    for (const nodes of scopes) {
      const node = nodes.find((n) => n.name === word);
      if (node) return `${word} = ${node.value}   (${node.type})`;
    }
    return null;
  }

  // ============================================================
  // Setup
  // ============================================================

  let hintTimer = null;
  function flashLockedHint() {
    const hint = $('locked-hint');
    hint.classList.remove('flash');
    void hint.offsetWidth; // restart the animation
    hint.classList.add('flash');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => hint.classList.remove('flash'), 1200);
  }

  function setupRowSplitter() {
    const col = document.querySelector('.side-col');
    const splitter = $('row-splitter');
    const setHeight = (px) => col.style.setProperty('--debug-h', `${Math.round(px)}px`);
    const save = () => ctx.lsSet('debugHeight', String(Math.round($('debug-panel').getBoundingClientRect().height)));
    const saved = Number(ctx.lsGet('debugHeight'));
    if (saved > 0) setHeight(saved);

    splitter.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      splitter.setPointerCapture(e.pointerId);
      splitter.classList.add('dragging');
      document.body.classList.add('resizing-rows');
      const top = col.getBoundingClientRect().top;
      const half = splitter.getBoundingClientRect().height / 2;
      const move = (ev) => setHeight(ev.clientY - top - half);
      const end = () => {
        splitter.removeEventListener('pointermove', move);
        splitter.removeEventListener('pointerup', end);
        splitter.removeEventListener('pointercancel', end);
        splitter.classList.remove('dragging');
        document.body.classList.remove('resizing-rows');
        save();
      };
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('pointerup', end);
      splitter.addEventListener('pointercancel', end);
    });
    splitter.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 80 : 20;
      const height = $('debug-panel').getBoundingClientRect().height;
      if (e.key === 'ArrowUp') setHeight(height - step);
      else if (e.key === 'ArrowDown') setHeight(height + step);
      else return;
      e.preventDefault();
      save();
    });
    splitter.addEventListener('dblclick', () => {
      col.style.removeProperty('--debug-h');
      try { localStorage.removeItem('debugHeight'); } catch { /* ignore */ }
    });
  }

  function start() {
    $('debug').addEventListener('click', startDebugging);
    $('dbg-continue').addEventListener('click', () => resume('continue'));
    $('dbg-over').addEventListener('click', () => resume('over'));
    $('dbg-into').addEventListener('click', () => resume('into'));
    $('dbg-out').addEventListener('click', () => resume('out'));
    $('dbg-pause').addEventListener('click', pause);
    $('dbg-bp-clear').addEventListener('click', (e) => {
      e.preventDefault(); // the button sits in a <summary>: do not fold the section
      for (const file of Object.keys(breakpoints)) ctx.editor.setBreakpoints(file, []);
      breakpoints = {};
      saveBreakpoints();
      renderBreakpoints();
    });
    $('dbg-watch-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('dbg-watch-input');
      addWatch(input.value);
      input.value = '';
    });

    document.addEventListener('keydown', (e) => {
      if (document.querySelector('dialog[open]') || e.ctrlKey || e.metaKey || e.altKey) return;
      const keys = {
        F5: () => (e.shiftKey ? !$('stop').disabled && $('stop').click()
          : session?.pausedId ? resume('continue') : startDebugging()),
        F6: () => pause(),
        F10: () => resume('over'),
        F11: () => resume(e.shiftKey ? 'out' : 'into'),
      };
      if (!keys[e.key]) return;
      e.preventDefault();
      keys[e.key]();
    });

    setupRowSplitter();
    render();
    updateButtons();
  }

  return {
    editorHooks: {
      initialBreakpoints: (name) => breakpoints[name] || [],
      onBreakpoints: (name, lines) => setFileBreakpoints(name, lines),
      isLocked: () => !!state.debugging,
      onLockedEdit: flashLockedHint,
      hoverValue,
    },
    start,
    updateButtons,
    onPaused,
    onPollRequest,
    onDone,
    onStopped,
    renameFile(oldName, newName) {
      if (breakpoints[oldName]) {
        breakpoints[newName] = breakpoints[oldName];
        delete breakpoints[oldName];
        saveBreakpoints();
      }
      renderBreakpoints();
    },
    deleteFile(name) {
      if (breakpoints[name]) {
        delete breakpoints[name];
        saveBreakpoints();
      }
      renderBreakpoints();
    },
  };
}
