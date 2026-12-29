// CodeMirror 6 editor for the debugger page (python-editor-debugger.html), with
// breakpoints and the current-line marker. The editor page has its own copy, editor.js.
// One view; each file keeps its own state (text, cursor, undo history).
// Colors come from CSS variables, so the light/dark switch is pure CSS.

import { EditorState, StateEffect, StateField, RangeSet, Annotation } from '@codemirror/state';
import {
  EditorView, keymap, lineNumbers, highlightActiveLineGutter,
  highlightSpecialChars, drawSelection, Decoration, ViewPlugin,
  gutter, GutterMarker, hoverTooltip,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  indentOnInput, bracketMatching, syntaxHighlighting, HighlightStyle, indentUnit,
} from '@codemirror/language';
import { python } from '@codemirror/lang-python';
import { tags as t } from '@lezer/highlight';

const highlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword], color: 'var(--syn-keyword)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--syn-string)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--syn-number)' },
  { tag: [t.comment, t.lineComment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.definition(t.variableName))], color: 'var(--syn-function)' },
  { tag: [t.definition(t.className), t.className], color: 'var(--syn-class)' },
  { tag: [t.self, t.special(t.variableName)], color: 'var(--syn-self)' },
  { tag: [t.operator, t.punctuation, t.bracket], color: 'var(--syn-punct)' },
  { tag: t.propertyName, color: 'var(--syn-property)' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--text)', backgroundColor: 'var(--editor-bg)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', fontSize: 'var(--code-size)', lineHeight: '1.55' },
  '.cm-content': { caretColor: 'var(--accent)' },
  '.cm-cursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '.cm-gutters': { backgroundColor: 'var(--editor-bg)', color: 'var(--muted)', border: 'none' },
  '.cm-activeLine': { backgroundColor: 'var(--active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--active-line)', color: 'var(--text)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--selection) !important',
  },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--bracket-match)', outline: 'none' },
  '.cm-errorLine': { backgroundColor: 'var(--error-line)' },
});

// ---------- Error line highlight ----------

const setErrorLine = StateEffect.define();
const errorLineMark = Decoration.line({ class: 'cm-errorLine' });

const errorLineField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) {
      if (e.is(setErrorLine)) {
        if (e.value == null) return Decoration.none;
        const line = tr.state.doc.line(e.value);
        return Decoration.set([errorLineMark.range(line.from)]);
      }
    }
    return tr.docChanged ? Decoration.none : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ---------- Active line ----------
// Like highlightActiveLine(), but off while text is selected. The active line's
// background would otherwise cover the selection drawn behind it.

const activeLineMark = Decoration.line({ class: 'cm-activeLine' });

const activeLineWhenEmpty = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view); }
  update(u) {
    if (u.docChanged || u.selectionSet) this.decorations = this.build(u.view);
  }
  build(view) {
    const sel = view.state.selection.main;
    if (!sel.empty) return Decoration.none;
    return Decoration.set([activeLineMark.range(view.state.doc.lineAt(sel.head).from)]);
  }
}, { decorations: (v) => v.decorations });

// ---------- Debugger: breakpoints and the current line ----------

// Text changes that come from outside (Python wrote the file) pass the read-only lock.
const external = Annotation.define();

const toggleBreakpoint = StateEffect.define();   // value: line number
const setBreakpoints = StateEffect.define();     // value: [line numbers]

class BreakpointMarker extends GutterMarker {
  toDOM() {
    const dot = document.createElement('span');
    dot.className = 'cm-bp';
    return dot;
  }
}
const breakpointMarker = new BreakpointMarker();

// Markers sit at the start of their line and move with the text.
const breakpointField = StateField.define({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      const doc = tr.newDoc;
      if (e.is(toggleBreakpoint)) {
        const line = doc.line(e.value);
        let found = false;
        set.between(line.from, line.to, () => { found = true; return false; });
        set = found
          ? set.update({ filter: (from) => from < line.from || from > line.to })
          : set.update({ add: [breakpointMarker.range(line.from)] });
      } else if (e.is(setBreakpoints)) {
        const starts = [...new Set(e.value.filter((n) => n >= 1 && n <= doc.lines))]
          .sort((a, b) => a - b).map((n) => breakpointMarker.range(doc.line(n).from));
        set = RangeSet.of(starts);
      }
    }
    return set;
  },
});

function breakpointLines(state) {
  const lines = new Set();
  const cursor = state.field(breakpointField).iter();
  for (; cursor.value; cursor.next()) lines.add(state.doc.lineAt(cursor.from).number);
  return [...lines].sort((a, b) => a - b);
}

// The line the program is stopped at: kind 'paused' (next line to run), 'frame'
// (a caller chosen in the call stack) or 'exception' (where the error happened).
const setDebugLine = StateEffect.define();      // value: {line, kind} or null

class ArrowMarker extends GutterMarker {
  constructor(kind) { super(); this.kind = kind; }
  eq(other) { return other.kind === this.kind; }
  toDOM() {
    const el = document.createElement('span');
    el.className = `cm-debug-arrow ${this.kind}`;
    return el;
  }
}

const debugLineField = StateField.define({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setDebugLine)) value = e.value;
    if (value && tr.docChanged) return null;
    return value;
  },
});

// Decorations need positions, not line numbers: build them from the state.
const debugLineDecorations = EditorView.decorations.compute([debugLineField, 'doc'], (state) => {
  const v = state.field(debugLineField);
  if (!v || v.line > state.doc.lines) return Decoration.none;
  return Decoration.set([Decoration.line({ class: `cm-debugLine ${v.kind}` }).range(state.doc.line(v.line).from)]);
});

function debugExtensions(name, hooks) {
  const toggle = (view, lineBlock) => {
    const line = view.state.doc.lineAt(lineBlock.from).number;
    view.dispatch({ effects: toggleBreakpoint.of(line) });
    return true;
  };
  const exts = [
    breakpointField,
    debugLineDecorations,
    gutter({
      class: 'cm-bp-gutter',
      markers: (view) => {
        const sets = [view.state.field(breakpointField)];
        const v = view.state.field(debugLineField);
        if (v && v.line <= view.state.doc.lines) {
          sets.push(RangeSet.of([new ArrowMarker(v.kind).range(view.state.doc.line(v.line).from)]));
        }
        return sets;
      },
      initialSpacer: () => breakpointMarker,
      domEventHandlers: { mousedown: (view, line) => toggle(view, line) },
    }),
    // Typing is blocked while the program is being debugged.
    EditorState.transactionFilter.of((tr) => {
      if (tr.docChanged && !tr.annotation(external) && hooks.isLocked()) {
        hooks.onLockedEdit();
        return [];
      }
      return tr;
    }),
    EditorView.updateListener.of((u) => {
      const touched = u.transactions.some((tr) => tr.effects.some((e) => e.is(toggleBreakpoint)));
      if (touched || (u.docChanged && u.state.field(breakpointField).size)) {
        hooks.onBreakpoints(name, breakpointLines(u.state));
      }
    }),
    hoverTooltip((view, pos) => {
      const word = view.state.wordAt(pos);
      if (!word) return null;
      const text = hooks.hoverValue(view.state.sliceDoc(word.from, word.to));
      if (text == null) return null;
      return {
        pos: word.from,
        end: word.to,
        above: true,
        create() {
          const dom = document.createElement('div');
          dom.className = 'cm-value-tip';
          dom.textContent = text;
          return { dom };
        },
      };
    }, { hoverTime: 250 }),
  ];
  return { exts, toggle };
}

// ---------- Editor ----------

/**
 * debug (optional, only on the debugger page): {
 *   initialBreakpoints(name) -> [lines], onBreakpoints(name, lines),
 *   isLocked() -> bool, onLockedEdit(), hoverValue(word) -> string | null }
 */
export function createEditor(parent, { onChange, onRun, debug = null }) {
  const states = new Map(); // file name -> EditorState
  let current = null;

  function extensionsFor(name) {
    const dbg = debug && name.endsWith('.py') ? debugExtensions(name, debug) : null;
    const exts = [
      ...(dbg ? [dbg.exts[0], debugLineField, ...dbg.exts.slice(1)] : []),
      dbg ? lineNumbers({ domEventHandlers: { mousedown: (view, line) => dbg.toggle(view, line) } }) : lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      activeLineWhenEmpty,
      indentUnit.of('    '),
      EditorState.tabSize.of(4),
      keymap.of([
        { key: 'Mod-Enter', run: () => { onRun(); return true; } },
        { key: 'Mod-s', run: () => true }, // files save automatically
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      theme,
      errorLineField,
      EditorView.updateListener.of((u) => {
        if (u.docChanged) onChange(name, u.state.doc.toString());
      }),
    ];
    if (name.endsWith('.py')) {
      exts.push(python(), indentOnInput(), bracketMatching(), syntaxHighlighting(highlightStyle));
    }
    return exts;
  }

  let debugLine = null; // {name, line, kind}

  function makeState(name, content) {
    let state = EditorState.create({ doc: content, extensions: extensionsFor(name) });
    if (debug && name.endsWith('.py')) {
      const effects = [setBreakpoints.of(debug.initialBreakpoints(name) || [])];
      if (debugLine && debugLine.name === name) effects.push(setDebugLine.of(debugLine));
      state = state.update({ effects }).state;
    }
    return state;
  }

  /** Applies effects to a file's state, whether it is on screen or stored. */
  function applyTo(name, effects) {
    if (name === current) view.dispatch({ effects });
    else if (states.has(name)) states.set(name, states.get(name).update({ effects }).state);
  }

  const view = new EditorView({ parent, state: EditorState.create({ doc: '' }) });

  function saveCurrent() {
    if (current) states.set(current, view.state);
  }

  return {
    /** Shows a file. Creates its state the first time. */
    open(name, content) {
      saveCurrent();
      if (!states.has(name)) states.set(name, makeState(name, content));
      current = name;
      view.setState(states.get(name));
    },

    /** Replaces a file's text from outside (e.g. Python wrote to it). Loses its undo history. */
    replace(name, content) {
      if (name === current) {
        const doc = view.state.doc.toString();
        if (doc !== content) {
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: content },
            annotations: external.of(true),
          });
        }
      } else {
        states.set(name, makeState(name, content));
      }
    },

    rename(oldName, newName, content) {
      saveCurrent();
      states.delete(oldName);
      states.set(newName, makeState(newName, content)); // language may change with the extension
      if (current === oldName) {
        current = newName;
        view.setState(states.get(newName));
      }
    },

    forget(name) {
      states.delete(name);
      if (current === name) current = null;
    },

    get currentFile() { return current; },

    highlightLine(lineNo) {
      const doc = view.state.doc;
      const n = Math.max(1, Math.min(lineNo, doc.lines));
      const line = doc.line(n);
      view.dispatch({
        effects: [setErrorLine.of(n), EditorView.scrollIntoView(line.from, { y: 'center' })],
        selection: { anchor: line.from },
      });
      view.focus();
    },

    focus() { view.focus(); },

    /** Shows (or with line null, clears) the debugger's current line. Does not take the focus. */
    setDebugLine(name, line, kind = 'paused') {
      if (!debug) return;
      if (debugLine && states.has(debugLine.name)) applyTo(debugLine.name, [setDebugLine.of(null)]);
      debugLine = line ? { name, line, kind } : null;
      if (!debugLine || !name.endsWith('.py')) return;
      const value = { line, kind };
      applyTo(name, [setDebugLine.of(value)]);
      if (name === current) {
        const doc = view.state.doc;
        const pos = doc.line(Math.max(1, Math.min(line, doc.lines))).from;
        view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'nearest', yMargin: 80 }) });
      }
    },

    /** Replaces a file's breakpoints (in the editor's copy, if the file was opened). */
    setBreakpoints(name, lines) {
      if (debug && name.endsWith('.py')) applyTo(name, [setBreakpoints.of(lines)]);
    },
  };
}
