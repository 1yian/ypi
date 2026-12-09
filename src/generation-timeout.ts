import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.2");
const GENERATION_IDLE_TIMEOUT_MS = 30 * 60_000;

type Dispatch = (options: Record<string, unknown>, handler: unknown) => boolean;

interface ComposableDispatcher {
  readonly dispatch: Dispatch;
  readonly compose: (interceptor: (dispatch: Dispatch) => Dispatch) => ComposableDispatcher;
}

const lengthened = new WeakSet<object>();

function isComposable(value: unknown): value is ComposableDispatcher {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<ComposableDispatcher>).dispatch === "function" &&
    typeof (value as Partial<ComposableDispatcher>).compose === "function"
  );
}

function lengthenGlobalDispatcher(): void {
  const current: unknown = Reflect.get(globalThis, GLOBAL_DISPATCHER);
  if (!isComposable(current) || lengthened.has(current)) return;
  const patient = current.compose(
    (dispatch) => (options, handler) =>
      dispatch(
        {
          ...options,
          bodyTimeout: GENERATION_IDLE_TIMEOUT_MS,
          headersTimeout: GENERATION_IDLE_TIMEOUT_MS,
        },
        handler,
      ),
  );
  lengthened.add(patient);
  Reflect.set(globalThis, GLOBAL_DISPATCHER, patient);
}

export default function ypiGenerationTimeout(pi: ExtensionAPI): void {
  const apply = (): void => {
    if (pi.getSettings().httpIdleTimeoutMs !== undefined) return;
    lengthenGlobalDispatcher();
  };
  pi.on("session_start", apply);
  pi.on("before_provider_request", () => {
    apply();
    return undefined;
  });
}
