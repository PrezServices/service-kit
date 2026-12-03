/** The Worker the workerd tests run beside: it answers nothing, because they call the kit's adapters directly. */
export default {
  fetch: (): Response => new Response("kit-test", { status: 200 }),
};
