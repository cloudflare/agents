/**
 * The one Workers AI model every test that calls a real model uses: the
 * nightly suites and the e2e test workers (Matt, 30 Nov). Change it here
 * only. A test that needs a behaviour only another provider has does not
 * belong in CI; it goes to verify's deployed checks.
 */
export const TEST_MODEL = "@cf/thinkingmachines/inkling-2-small";
