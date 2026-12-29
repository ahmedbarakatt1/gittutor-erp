export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { parseServerConfig } = await import("./server/config");
    const { assertReleaseApproval } = await import("./server/release-approval");
    assertReleaseApproval(parseServerConfig(process.env));
  }
}
