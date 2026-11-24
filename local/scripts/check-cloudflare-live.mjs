export async function checkCloudflareLive(base) {
  const response = await fetch(new URL("/api/health/live", base), { redirect: "manual" });
  if (response.status !== 200) {
    throw new Error(`/api/health/live returned ${response.status}. Verify the public health path reaches the Worker.`);
  }
  const health = await response.json().catch(() => null);
  if (health?.ok !== true || health.service !== "subboost-local") {
    throw new Error("/api/health/live did not return the expected SubBoost health response.");
  }
}
