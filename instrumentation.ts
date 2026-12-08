export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startAutopub } = await import("./lib/autopub");
    startAutopub();
  }
}
