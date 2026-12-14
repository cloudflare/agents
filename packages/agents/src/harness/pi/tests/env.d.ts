/// <reference types="@cloudflare/vitest-plugin/types" />

declare namespace Cloudflare {
  interface Env {
    PI_HARNESS_TEST: DurableObjectNamespace<
      import("./worker").PiHarnessTestObject
    >;
    PI_STORE_TEST: DurableObjectNamespace<import("./worker").PiStoreTestObject>;
    PI_NO_DEFAULTS_TEST: DurableObjectNamespace<
      import("./worker").PiNoDefaultsTestObject
    >;
    PI_FACTORY_TEST: DurableObjectNamespace<
      import("./worker").PiFactoryTestObject
    >;
    PI_FLAKY_FACTORY_TEST: DurableObjectNamespace<
      import("./worker").PiFlakyFactoryTestObject
    >;
    PI_BROWSER_TEST: DurableObjectNamespace<
      import("./worker").PiBrowserTestObject
    >;
    PI_WEB_TEST: DurableObjectNamespace<import("./worker").PiWebTestObject>;
    PI_WIRE_TEST: DurableObjectNamespace<import("./worker").PiWireTestObject>;
    PI_TRACING_TEST: DurableObjectNamespace<
      import("./worker").PiTracingTestObject
    >;
    LOADER: WorkerLoader;
  }
}
