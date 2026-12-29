// Web Worker that runs Python with Pyodide, for the debugger page
// (python-editor-debugger.html). The editor page has its own copy, worker.js.
//
// Messages from the page:
//   {type: 'init', inputAvailable}   load Pyodide
//   {type: 'run', files}             write files, run main.py, send back the files
//   {type: 'debug', files, breakpoints, watches, stopOnEntry}
//                                    the same, under the debugger
// Messages to the page:
//   {type: 'progress', text} | {type: 'ready', version} | {type: 'initError', message}
//   {type: 'out', stream: 'stdout'|'stderr', text}
//   {type: 'inputRequest', id}
//   {type: 'paused', id, data}       the debugger stopped; answer id with the next command
//   {type: 'pollRequest', id}        the program runs; answer id at once with changes, or ''
//   {type: 'done', error, exitMessage, files, elapsed, debugState}

const PYODIDE_VERSION = '0.29.5';
const PYODIDE_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const HOME = '/home/pyodide';
const MAX_SYNC_BYTES = 2 * 1024 * 1024; // files bigger than this are not sent back

let pyodide = null;
let inputAvailable = false;

// ---------- Output (batched, so a print loop does not flood the page) ----------

const pending = { stdout: '', stderr: '' };
let lastFlush = 0;

function flushOutput() {
  for (const stream of ['stdout', 'stderr']) {
    if (pending[stream]) {
      postMessage({ type: 'out', stream, text: pending[stream] });
      pending[stream] = '';
    }
  }
  lastFlush = Date.now();
}

function makeWriter(stream) {
  const decoder = new TextDecoder();
  return {
    write(bytes) {
      pending[stream] += decoder.decode(bytes, { stream: true });
      if (pending[stream].length > 8192 || Date.now() - lastFlush > 30) flushOutput();
      return bytes.length;
    },
  };
}

// ---------- input(): synchronous XHR answered by the Service Worker ----------

function newId() {
  if (self.crypto && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// Blocks until the page answers request `id` (through the Service Worker).
function waitForAnswer(id) {
  for (;;) {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', `__pyinput__?id=${encodeURIComponent(id)}`, false);
    xhr.send();
    if (xhr.status !== 200) throw new Error(`input channel answered ${xhr.status}`);
    const data = JSON.parse(xhr.responseText);
    if (!data.retry) return String(data.value ?? '');
  }
}

// Called from Python. Blocks until the user presses Enter in the console.
self.requestInputSync = function () {
  flushOutput();
  const id = newId();
  postMessage({ type: 'inputRequest', id });
  return waitForAnswer(id);
};

// Called from the debugger. Shows where the program stopped and blocks until
// the page sends the next command (continue, step, ...) as a JSON string.
self.debugPauseSync = function (payloadJson) {
  flushOutput();
  const id = newId();
  postMessage({ type: 'paused', id, data: JSON.parse(payloadJson) });
  return waitForAnswer(id);
};

// Called from the debugger now and then while the program runs. The page answers at
// once: what changed (pause request, breakpoints, watches) as a JSON string, or ''.
self.debugPollSync = function () {
  flushOutput();
  const id = newId();
  postMessage({ type: 'pollRequest', id });
  return waitForAnswer(id);
};

self.inputIsAvailable = () => inputAvailable;

// ---------- Python side ----------

const PY_SETUP = String.raw`
import sys, os, builtins, importlib, runpy, traceback

HOME = "/home/pyodide"
sys.dont_write_bytecode = True
os.chdir(HOME)
if HOME not in sys.path:
    sys.path.insert(0, HOME)

def _input(prompt=""):
    import js
    if not js.inputIsAvailable():
        raise RuntimeError(
            "input() is not available. Reload the page; if you opened the file "
            "directly (file://), serve the folder with a web server instead.")
    sys.stdout.write(str(prompt))
    sys.stdout.flush()
    sys.stderr.flush()
    return str(js.requestInputSync())

builtins.input = _input

def _short(path):
    if path and path.startswith(HOME + "/"):
        return path[len(HOME) + 1:]
    return path

def _is_user(path):
    return bool(path) and path.startswith(HOME + "/")

def _format_error(exc):
    te = traceback.TracebackException(type(exc), exc, exc.__traceback__)
    # Drop chained exceptions and every frame that is not in the student's files.
    te.__cause__ = None
    te.__context__ = None
    frames = [f for f in te.stack if _is_user(f.filename)]
    for f in frames:
        f.filename = _short(f.filename)
    te.stack = traceback.StackSummary.from_list(frames)
    if getattr(te, "filename", None):
        te.filename = _short(te.filename)
    return "".join(te.format())

def _prepare():
    # Fresh start: forget the student's modules so edited files are imported again.
    for name, mod in list(sys.modules.items()):
        if _is_user(getattr(mod, "__file__", None) or ""):
            del sys.modules[name]
    importlib.invalidate_caches()
    os.chdir(HOME)

def _exit_message(e):
    code = e.code
    if code is None or code == 0:
        return None
    if isinstance(code, int):
        return f"Process exited with code {code}"
    return str(code)

def _flush():
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass

def _run_main():
    _prepare()
    try:
        runpy.run_path(HOME + "/main.py", run_name="__main__")
        return (None, None)
    except SystemExit as e:
        return (None, _exit_message(e))
    except BaseException as e:
        return (_format_error(e), None)
    finally:
        _flush()
`;

// ---------- Debugger (Python side) ----------
//
// sys.settrace calls us before every line of the student's files. We decide whether
// to stop there (step, breakpoint, pause request); when we stop we send the call
// stack and the variables to the page and wait for the next command.

const PY_DEBUG = String.raw`
import json, time, types, reprlib, bisect, itertools

_HOME_SLASH = HOME + "/"
_MAX_CHILDREN = 100     # items shown inside one list / dict / object
_MAX_NODES = 4000       # values described in one stop, all frames together
_MAX_FRAMES = 40        # frames shown in the call stack
_POLL_SECONDS = 0.2     # how often a running program checks for "Pause"

_repr = reprlib.Repr()
_repr.maxstring = 120
_repr.maxother = 120
_repr.maxlong = 60
_repr.maxlist = _repr.maxtuple = _repr.maxset = _repr.maxfrozenset = _repr.maxdeque = 15
_repr.maxdict = 10
_repr.maxlevel = 3

_ATOMIC = (int, float, complex, bool, str, bytes, bytearray, type(None), range)
_HIDDEN_GLOBALS = (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, type)

def _safe_repr(value):
    try:
        return _repr.repr(value)
    except BaseException as e:
        return f"<repr failed: {type(e).__name__}>"

# (list of (name, value), total count), or None if the value has no parts to show.
def _children(value):
    try:
        if isinstance(value, _ATOMIC):
            return None
        if isinstance(value, (list, tuple)):
            return [(f"[{i}]", v) for i, v in zip(range(_MAX_CHILDREN), value)], len(value)
        if isinstance(value, dict):
            return [(_safe_repr(k), v) for k, v in itertools.islice(value.items(), _MAX_CHILDREN)], len(value)
        if isinstance(value, (set, frozenset)):
            return [("", v) for v in itertools.islice(value, _MAX_CHILDREN)], len(value)
        if isinstance(value, (types.ModuleType, types.FunctionType, types.BuiltinFunctionType,
                              types.MethodType, type)):
            return None
        attrs = getattr(value, "__dict__", None)
        if isinstance(attrs, dict):
            items = [(k, v) for k, v in attrs.items() if not k.startswith("__")]
            return (items[:_MAX_CHILDREN], len(items)) if items else None
    except BaseException:
        pass
    return None

class _Describer:
    def __init__(self):
        self.budget = _MAX_NODES

    def node(self, name, value, depth=3):
        self.budget -= 1
        node = {"name": name, "type": type(value).__name__, "value": _safe_repr(value)}
        if depth > 0 and self.budget > 0:
            kids = _children(value)
            if kids:
                items, total = kids
                node["children"] = [self.node(n, v, depth - 1) for n, v in items if self.budget > 0]
                node["total"] = total
        return node

    def scope(self, mapping, is_global):
        out = []
        try:
            items = list(mapping.items())
        except BaseException:
            return out
        for name, value in items:
            if name.startswith("__") and name.endswith("__"):
                continue
            if is_global and isinstance(value, _HIDDEN_GLOBALS):
                continue
            out.append(self.node(name, value))
        return out

# frames: [(frame, line)], innermost first.
def _snapshot(frames, reason, watches, selected=0, refresh=False, exception=None):
    d = _Describer()
    stack, globals_by_file = [], {}
    shown = frames[:_MAX_FRAMES]
    selected = max(0, min(selected, len(shown) - 1))
    for frame, line in shown:
        is_module = frame.f_locals is frame.f_globals
        stack.append({
            "name": frame.f_code.co_name,
            "file": _short(frame.f_code.co_filename),
            "line": line,
            "locals": None if is_module else d.scope(frame.f_locals, False),
        })
    for frame, _ in shown:
        file = _short(frame.f_code.co_filename)
        if file not in globals_by_file:
            globals_by_file[file] = d.scope(frame.f_globals, True)
    results = []
    if shown:
        frame = shown[selected][0]
        for expr in watches:
            try:
                results.append(d.node(expr, eval(expr, frame.f_globals, frame.f_locals), 2))
            except BaseException as e:
                results.append({"name": expr, "error": f"{type(e).__name__}: {e}"})
    return {
        "reason": reason, "exception": exception, "selected": selected, "refresh": refresh,
        "stack": stack, "hiddenFrames": len(frames) - len(shown),
        "globals": globals_by_file, "watches": results,
    }

def _user_frames(frame):
    out = []
    while frame is not None:
        if frame.f_code.co_filename.startswith(_HOME_SLASH):
            out.append((frame, frame.f_lineno))
        frame = frame.f_back
    return out

def _depth(frame):
    n = 0
    while frame is not None:
        n += 1
        frame = frame.f_back
    return n

def _code_lines(code, acc):
    for _, _, line in code.co_lines():
        if line is not None:
            acc.add(line)
    for const in code.co_consts:
        if isinstance(const, types.CodeType):
            _code_lines(const, acc)

class _Debugger:
    def __init__(self, breakpoints, watches, stop_on_entry):
        self.line_cache = {}
        self.bps = {}
        self.set_breakpoints(breakpoints)
        self.watches = list(watches)
        self.mode = "entry" if stop_on_entry else "continue"
        self.target_depth = 0
        self.pause_seq = 0          # last "Pause" click that was handled
        self.pause_requested = False
        self.counter = 0
        self.last_poll = time.monotonic()

    # Lines where Python can stop. A breakpoint on a blank line or a comment
    # moves to the next line that runs.
    def code_lines(self, file):
        if file not in self.line_cache:
            try:
                with open(_HOME_SLASH + file, encoding="utf-8") as fh:
                    code = compile(fh.read(), _HOME_SLASH + file, "exec")
                acc = set()
                _code_lines(code, acc)
                self.line_cache[file] = sorted(acc)
            except BaseException:
                self.line_cache[file] = None
        return self.line_cache[file]

    def set_breakpoints(self, breakpoints):
        result = {}
        for file, lines in (breakpoints or {}).items():
            valid = self.code_lines(file)
            mapped = set()
            for line in lines:
                if valid is None:
                    mapped.add(line)
                else:
                    i = bisect.bisect_left(valid, line)
                    if i < len(valid):
                        mapped.add(valid[i])
            if mapped:
                result[_HOME_SLASH + file] = mapped
        self.bps = result

    # Applies breakpoints / watches from the page. True if it holds a new "Pause" click.
    def apply(self, cmd):
        if "breakpoints" in cmd:
            self.set_breakpoints(cmd["breakpoints"])
        if "watches" in cmd:
            self.watches = list(cmd["watches"])
        seq = int(cmd.get("pauseSeq") or 0)
        if seq > self.pause_seq:
            self.pause_seq = seq
            return True
        return False

    def trace_call(self, frame, event, arg):
        if frame.f_code.co_filename.startswith(_HOME_SLASH):
            return self.trace_line
        return None

    def trace_line(self, frame, event, arg):
        if event == "line":
            self.on_line(frame)
        return self.trace_line

    def on_line(self, frame):
        mode = self.mode
        reason = None
        if mode == "entry":
            reason = "entry"
        elif mode == "into":
            reason = "step"
        elif mode == "over":
            if _depth(frame) <= self.target_depth:
                reason = "step"
        elif mode == "out":
            if _depth(frame) < self.target_depth:
                reason = "step"
        if reason is None:
            lines = self.bps.get(frame.f_code.co_filename)
            if lines and frame.f_lineno in lines:
                reason = "breakpoint"
        if reason is None:
            self.counter += 1
            if self.counter >= 64:
                self.counter = 0
                now = time.monotonic()
                if now - self.last_poll >= _POLL_SECONDS:
                    self.last_poll = now
                    self.poll()
                    if self.pause_requested:
                        reason = "pause"
        if reason:
            self.pause(frame, reason)

    def poll(self):
        import js
        raw = str(js.debugPollSync())
        if raw and self.apply(json.loads(raw)):
            self.pause_requested = True

    def pause(self, frame, reason):
        import js
        frames = _user_frames(frame)
        selected, refresh = 0, False
        while True:
            payload = _snapshot(frames, reason, self.watches, selected, refresh)
            cmd = json.loads(str(js.debugPauseSync(json.dumps(payload))))
            self.apply(cmd)
            selected = int(cmd.get("frame") or 0)
            action = cmd.get("action")
            if action in ("continue", "into", "over", "out"):
                break
            refresh = True  # "refresh": the watches or the selected frame changed
        self.mode = action
        self.target_depth = _depth(frame)
        self.pause_requested = False
        self.counter = 0
        self.last_poll = time.monotonic()

def _error_state(dbg, exc):
    frames = []
    tb = exc.__traceback__
    while tb is not None:
        if tb.tb_frame.f_code.co_filename.startswith(_HOME_SLASH):
            frames.append((tb.tb_frame, tb.tb_lineno))
        tb = tb.tb_next
    if not frames:
        return None
    frames.reverse()
    message = f"{type(exc).__name__}: {exc}"
    return json.dumps(_snapshot(frames, "exception", dbg.watches, 0, False, message))

def _run_debug(breakpoints_json, watches_json, stop_on_entry):
    _prepare()
    dbg = _Debugger(json.loads(breakpoints_json), json.loads(watches_json), bool(stop_on_entry))
    sys.settrace(dbg.trace_call)
    try:
        runpy.run_path(HOME + "/main.py", run_name="__main__")
        return (None, None, None)
    except SystemExit as e:
        sys.settrace(None)
        return (None, _exit_message(e), None)
    except BaseException as e:
        sys.settrace(None)
        try:
            state = _error_state(dbg, e)
        except BaseException:
            state = None
        return (_format_error(e), None, state)
    finally:
        sys.settrace(None)
        _flush()
`;

// ---------- File system ----------

function clearHome() {
  const FS = pyodide.FS;
  for (const name of FS.readdir(HOME)) {
    if (name === '.' || name === '..') continue;
    const path = `${HOME}/${name}`;
    if (FS.isFile(FS.stat(path).mode)) FS.unlink(path);
  }
}

function writeFiles(files) {
  clearHome();
  for (const [name, content] of Object.entries(files)) {
    pyodide.FS.writeFile(`${HOME}/${name}`, content, { encoding: 'utf8' });
  }
}

// Reads every top-level text file back, so files made by open(..., "w") show up.
function readFiles() {
  const FS = pyodide.FS;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const result = {};
  for (const name of FS.readdir(HOME)) {
    if (name === '.' || name === '..') continue;
    const path = `${HOME}/${name}`;
    const stat = FS.stat(path);
    if (!FS.isFile(stat.mode) || stat.size > MAX_SYNC_BYTES) continue;
    try {
      result[name] = decoder.decode(FS.readFile(path));
    } catch {
      // Not UTF-8 text (e.g. a binary file): leave it out.
    }
  }
  return result;
}

// ---------- Messages ----------

async function init(msg) {
  inputAvailable = !!msg.inputAvailable;
  try {
    postMessage({ type: 'progress', text: 'Downloading the Python runtime…' });
    importScripts(`${PYODIDE_URL}pyodide.js`);
    pyodide = await loadPyodide({ indexURL: PYODIDE_URL });
    postMessage({ type: 'progress', text: 'Starting Python…' });
    pyodide.setStdout(makeWriter('stdout'));
    pyodide.setStderr(makeWriter('stderr'));
    pyodide.runPython(PY_SETUP);
    pyodide.runPython(PY_DEBUG);
    const version = pyodide.runPython('import sys; sys.version.split()[0]');
    postMessage({ type: 'ready', version });
  } catch (err) {
    postMessage({ type: 'initError', message: String(err && err.message || err) });
  }
}

function run(msg) {
  const started = performance.now();
  let error = null;
  let exitMessage = null;
  let debugState = null;
  let files = null;
  try {
    writeFiles(msg.files);
    let result;
    if (msg.type === 'debug') {
      result = pyodide.globals.get('_run_debug')(
        JSON.stringify(msg.breakpoints || {}), JSON.stringify(msg.watches || []), !!msg.stopOnEntry);
      [error, exitMessage, debugState] = result.toJs();
    } else {
      result = pyodide.globals.get('_run_main')();
      [error, exitMessage] = result.toJs();
    }
    result.destroy();
  } catch (err) {
    error = `Internal error: ${err && err.message || err}`;
  }
  flushOutput();
  try {
    files = readFiles();
  } catch {
    files = null;
  }
  postMessage({
    type: 'done', error, exitMessage, files, elapsed: performance.now() - started,
    debugState: debugState ? JSON.parse(debugState) : null,
  });
}

self.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === 'init') init(msg);
  else if (msg.type === 'run' || msg.type === 'debug') run(msg);
};
