/** Runs once before the whole suite: remember when it started, so teardown can tell test-made rows apart */
export default async function setup() {
  process.env.TEST_RUN_STARTED_AT = new Date().toISOString();
}
