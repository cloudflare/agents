// The tests run pi in the test isolate; the Worker itself serves nothing.
export default {
  fetch: () => new Response(null, { status: 404 })
};
