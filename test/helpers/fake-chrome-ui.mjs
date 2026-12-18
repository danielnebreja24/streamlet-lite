// Fakes for the extension's UI scripts (popup.js, content.js): a controllable clock, a recording
// `chrome` object and a helper that lets pending promise chains settle.

// Lets every queued microtask and promise continuation run (several awaits deep).
export async function flush(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

// A manual clock: timers only fire when the test calls advance().
export function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const clock = {
    setTimeout(fn, ms = 0, ...args) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    pending: () => timers.size,
    // Runs every timer due within `ms`, in time order, letting promises settle after each one.
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        let dueId = null;
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at <= end && (!due || timer.at < due.at)) {
            dueId = id;
            due = timer;
          }
        }
        if (!due) break;
        timers.delete(dueId);
        now = due.at;
        due.fn(...due.args);
        await flush();
      }
      now = end;
      await flush();
    },
  };
  return clock;
}

// A promise the test resolves or rejects later.
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Objects made inside the script's VM context have that context's prototypes; copy them into this
// realm so assert.deepEqual compares only their contents.
export const plain = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

// onMessage(message) answers runtime.sendMessage; it may return a value or a promise, or throw
// (which becomes a rejected promise, like a closed message port). Every message is recorded in `sent`.
export function createChrome({ onMessage = () => undefined, tabs = [], storage = {} } = {}) {
  const sent = [];
  const stored = [];
  const local = { ...storage };
  const chrome = {
    runtime: {
      sendMessage(message) {
        sent.push(plain(message));
        try {
          return Promise.resolve(onMessage(message));
        } catch (err) {
          return Promise.reject(err);
        }
      },
    },
    tabs: {
      query: async () => tabs,
    },
    storage: {
      local: {
        async get(defaults) {
          return { ...defaults, ...local };
        },
        async set(values) {
          stored.push(plain(values));
          Object.assign(local, values);
        },
      },
    },
  };
  return { chrome, sent, stored, local, ofType: (type) => sent.filter((m) => m.type === type) };
}

// Opens the real popup.html in linkedom and runs title.js then popup.js in one context, as the
// popup page does. `respond` overrides the default worker answers per message type: a value, or a
// function of the message (which may return a promise or throw).
export async function loadPopup({
  items = [], tab = { id: 7, title: "Example tab", url: "https://site.example/watch" }, tabs,
  respond = {}, storage = {},
} = {}) {
  const [{ parseHTML }, { readFileSync }, { join }, vm, { loadScript, runIn, ROOT }] = await Promise.all([
    import("linkedom"), import("node:fs"), import("node:path"), import("node:vm"), import("./load-script.mjs"),
  ]);
  const { window, document } = parseHTML(readFileSync(join(ROOT, "popup.html"), "utf8"));
  selectValueShim(window);
  const clock = createClock();
  let build;
  const defaults = {
    build: () => ({ build }),
    list: () => ({ items }),
    jobs: () => ({ jobs: [] }),
  };
  const fake = createChrome({
    tabs: tabs ?? (tab ? [tab] : []),
    storage,
    onMessage(message) {
      const answer = message.type in respond ? respond[message.type] : defaults[message.type];
      return typeof answer === "function" ? answer(message) : answer;
    },
  });
  let uuid = 0;
  const ctx = loadScript("title.js", {
    document, chrome: fake.chrome, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    crypto: { randomUUID: () => `job-${++uuid}` },
  });
  build = vm.runInContext("STREAMLET_BUILD", ctx);
  runIn(ctx, "popup.js");
  await flush();
  const $ = (id) => document.getElementById(id);
  const rowView = (li) => ({
    li,
    name: li.querySelector(".name"),
    meta: li.querySelector(".meta"),
    track: li.querySelector(".progress-track"),
    bar: li.querySelector(".progress-bar"),
    button: li.querySelector(".actions button:not(.cancel):not(.remove)"),
    cancel: li.querySelector(".cancel"),
    remove: li.querySelector(".remove"),
  });
  return {
    window, document, ctx, clock, build, tab, ...fake, $,
    rows: () => [...$("list").querySelectorAll(":scope > li")].map(rowView),
    jobRows: () => [...$("jobList").querySelectorAll(":scope > li")].map(rowView),
    rowView,
    click: (el) => el.dispatchEvent(new window.Event("click")),
  };
}

// linkedom's <select>.value has no setter; give it the browser behaviour (selects the matching option).
function selectValueShim(window) {
  const proto = window.HTMLSelectElement.prototype;
  if (proto.__streamletValueShim) return;
  Object.defineProperty(proto, "__streamletValueShim", { value: true });
  Object.defineProperty(proto, "value", {
    configurable: true,
    get() {
      const options = [...this.querySelectorAll("option")];
      const chosen = options.find((o) => o.hasAttribute("selected")) || options[0];
      return chosen ? chosen.getAttribute("value") ?? chosen.textContent : "";
    },
    set(value) {
      for (const option of this.querySelectorAll("option")) {
        option.toggleAttribute("selected", option.getAttribute("value") === String(value));
      }
    },
  });
}
