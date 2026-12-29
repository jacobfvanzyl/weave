import { createRoot } from "react-dom/client";
import { useLayoutEffect, useRef, useState } from "react";
import "./style.css";

type Block = "a" | "b";
type Action = "home" | "back" | "forward" | "reload" | "focus" | "inspect";
type Request =
  | { kind: "layout"; bounds: ReturnType<typeof measure>[] | null }
  | { kind: "browser"; block: Block; action: Action }
  | { kind: "review" };

declare global {
  interface Window {
    __TAURI_INTERNALS__: { invoke(command: "control", args: { request: Request }): Promise<string> };
  }
}

const blocks = ["a", "b"] as const;
const actions: [Action, string][] = [
  ["back", "←"], ["forward", "→"], ["reload", "↻"], ["home", "Home"],
  ["focus", "Focus"], ["inspect", "Inspect"],
];

function measure(id: Block) {
  const { x, y, width, height } = document.getElementById(id)!.getBoundingClientRect();
  return { x: Math.round(x), y: Math.round(y), width: Math.floor(width), height: Math.floor(height) };
}

// Serialize native updates. A late resize must never re-show a guest over a sheet.
let tail = Promise.resolve();
function send(request: Request) {
  const result = tail.then(() => window.__TAURI_INTERNALS__.invoke("control", { request }));
  tail = result.then(() => {}, () => {});
  return result;
}

function Project() {
  const [stacked, stack] = useState(false);
  const [swapped, swap] = useState(false);
  const [ratio, resize] = useState(50);
  const [runtime, identify] = useState("Connecting…");
  const [status, report] = useState("Set A to Lake and B to Fern");
  const [modal, setModal] = useState(false);
  const covered = useRef(false);
  const sheet = useRef<HTMLDialogElement>(null);
  const layoutButton = useRef<HTMLButtonElement>(null);

  function sync() {
    return send({ kind: "layout", bounds: covered.current ? null : blocks.map(measure) });
  }

  function browse(block: Block, action: Action) {
    if (!covered.current) {
      void send({ kind: "browser", action, block }).then(
        () => report(block.toUpperCase() + " · " + action + " requested"),
        error => report(String(error)),
      );
    }
  }

  useLayoutEffect(() => {
    function focus(event: Event) {
      if (covered.current) return;
      const block = (event as CustomEvent).detail;
      if (block === "a" || block === "b") browse(block, "focus");
      else layoutButton.current?.focus();
    }
    window.addEventListener("focus-block", focus);
    return () => window.removeEventListener("focus-block", focus);
  }, []);

  useLayoutEffect(() => {
    let frame = 0;
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!covered.current) void sync().then(identify, e => report(String(e)));
      });
    }
    const observer = new ResizeObserver(schedule);
    for (const id of blocks) observer.observe(document.getElementById(id)!);
    schedule(); // A swap can move equal-sized slots without resizing them.
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, [stacked, swapped, ratio]);

  async function open() {
    if (covered.current) return;
    covered.current = true;
    try {
      await sync();
      setModal(true);
      sheet.current!.showModal();
    } catch (error) {
      report(String(error));
      covered.current = false;
      void sync().catch(e => report(String(e)));
    }
  }
  function close() {
    setModal(false);
    covered.current = false;
    void sync().catch(e => report(String(e)));
    layoutButton.current?.focus();
  }

  const tracks = String(ratio) + "fr " + (100 - ratio) + "fr";
  return <main>
    <header><strong>Browser Zero</strong><span>/</span> Fieldwork <small>Local Project</small>
      <output>{runtime}</output>
    </header>
    <nav>
      <button ref={layoutButton} onClick={() => stack(!stacked)}>{stacked ? "Side by side" : "Stack"}</button>
      <button onClick={() => swap(!swapped)}>Swap</button>
      <input aria-label="Split" type="range" min="40" max="60" value={ratio}
        onChange={e => resize(e.currentTarget.valueAsNumber)} />
      <span>{ratio}%</span>
      <button className="primary" onClick={open}>Agent review…</button>
    </nav>
    <section style={stacked ? { gridTemplateRows: tracks } : { gridTemplateColumns: tracks }}>
      {blocks.map(id =>
        <article key={id} style={{ order: +(swapped === (id === "a")) }}>
          <nav aria-label={"Block " + id.toUpperCase()}>
            <b>{id.toUpperCase()}</b>
            {actions.map(([action, text]) =>
              <button key={action} aria-label={action} onClick={() => browse(id, action)}>{text}</button>)}
          </nav>
          <div id={id} className="slot" />
        </article>)}
    </section>
    <footer><output role="status">{status}</output><span>⌘0 Layout　⌘1 A　⌘2 B</span></footer>
    <dialog ref={sheet} onClose={close} aria-label="Agent review">
      <small>BLOCK A · LAKE</small>
      <h2>Mark this sample reviewed?</h2>
      <p>The agent can check one box on the synthetic home page.</p>
      <code>http://127.0.0.1:43841/</code>
      <nav>
        <button autoFocus onClick={() => sheet.current?.close()}>Cancel</button>
        <button disabled={!modal} className="primary" onClick={() => {
          setModal(false);
          void send({ kind: "review" }).then(report, e => report(String(e)))
            .finally(() => sheet.current?.close());
        }}>Approve once</button>
      </nav>
    </dialog>
  </main>;
}

createRoot(document.getElementById("root")!).render(<Project />);
