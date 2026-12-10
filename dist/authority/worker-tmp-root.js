/**
 * Tests only: the one root a test run gives workers' temp folders instead of the machine's per-user
 * ones (src/authority/worker-tmp.ts, #498). Its own module with no imports, so the suite's setup file
 * sets it without loading Orchid's modules before a test file fakes the platform or mocks one.
 */
let rootForTests;
/** Put workers' temp folders under `root` (a fresh folder of the test run's), or back with undefined. */
export function useWorkerTmpRootForTests(root) {
    rootForTests = root;
}
/** The test run's root, when one is set. */
export function workerTmpRootForTests() {
    return rootForTests;
}
