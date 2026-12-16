type Listener = (event: string, payload?: unknown) => void;
type TopicStates = Record<string, boolean>;

interface Deps {
  /** Resolves with whether each topic is joined. A rejection makes the watcher ask again. */
  setTopics: (topics: string[]) => TopicStates | void | Promise<TopicStates | void>;
  onSignal: (handler: (topic: string, event: string, payload?: unknown) => void) => () => void;
  onConnection: (handler: (connected: boolean) => void) => () => void;
  onTopicState?: (handler: (topic: string, connected: boolean) => void) => () => void;
  /** Calls the handler when the window may have missed signals. Every topic is then told `catch-up`. */
  onWake?: (handler: () => void) => () => void;
}

const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 30_000;

/**
 * The window side of the signals. It keeps the listeners per topic, tells main the whole list of topics whenever
 * that list changes (batched, so a screen that mounts several watchers sends one message), and passes
 * each signal from main to the listeners of its topic. A new page sends an empty list first, which drops
 * what main still holds for the page before it. A list that main does not take is sent again with a growing delay.
 */
export function createWindowSignalWatcher({ setTopics, onSignal, onConnection, onTopicState, onWake }: Deps) {
  const listeners = new Map<string, Set<Listener>>();
  const connectionListeners = new Set<(connected: boolean) => void>();
  const topicListeners = new Map<string, Set<(connected: boolean) => void>>();
  const topicStates = new Map<string, boolean>();
  // Main tells the page the state after each list. Until then nothing is known, so nothing counts as joined.
  let connected = false;
  let scheduled = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let sendId = 0;

  const setTopicState = (topic: string, next: boolean) => {
    const before = topicStates.get(topic) ?? false;
    topicStates.set(topic, next);
    if (before === next) return;
    topicListeners.get(topic)?.forEach((listener) => listener(next));
  };

  const send = async (attempt = 0) => {
    scheduled = false;
    clearTimeout(retryTimer);
    const id = ++sendId;
    const topics = [...listeners.keys()];
    try {
      const joined = await setTopics(topics);
      if (id !== sendId || !joined) return;
      for (const topic of topics) setTopicState(topic, joined[topic] === true);
    } catch {
      if (id !== sendId) return;
      retryTimer = setTimeout(() => void send(attempt + 1), Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt));
    }
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => void send());
  };

  onSignal((topic, event, payload) => listeners.get(topic)?.forEach((listener) => listener(event, payload)));
  onConnection((next) => {
    connected = next;
    connectionListeners.forEach((listener) => listener(next));
  });
  onTopicState?.((topic, next) => setTopicState(topic, next));
  onWake?.(() => listeners.forEach((set) => set.forEach((listener) => listener("catch-up"))));
  void send();

  /** With a topic, reports whether that topic is joined. Without one, whether every topic is. */
  function watchConnection(onChange: (connected: boolean) => void, topic?: string): () => void {
    if (topic === undefined) {
      connectionListeners.add(onChange);
      onChange(connected);
      return () => void connectionListeners.delete(onChange);
    }
    const set = topicListeners.get(topic) ?? new Set<(connected: boolean) => void>();
    set.add(onChange);
    topicListeners.set(topic, set);
    onChange(topicStates.get(topic) ?? false);
    return () => {
      set.delete(onChange);
      if (set.size === 0 && topicListeners.get(topic) === set) topicListeners.delete(topic);
    };
  }

  function watch(topic: string, listener: Listener): () => void {
    const set = listeners.get(topic) ?? new Set<Listener>();
    const isNew = !listeners.has(topic);
    set.add(listener);
    listeners.set(topic, set);
    if (isNew) schedule();
    return () => {
      set.delete(listener);
      if (set.size > 0) return;
      listeners.delete(topic);
      topicStates.delete(topic);
      schedule();
    };
  };

  return { watch, watchConnection };
}
