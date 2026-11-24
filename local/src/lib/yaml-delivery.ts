import { generateSubscriptionYaml, type GeneratedSubscriptionYaml } from "./subscription-service";

export async function getSubscriptionYamlForDelivery(token: string): Promise<GeneratedSubscriptionYaml | "pending" | null> {
  return generateSubscriptionYaml(token);
}

export async function getYamlGenerationFailure(_token: string): Promise<{ retryAfterSeconds: number } | null> {
  return null;
}
