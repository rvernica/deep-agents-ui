import { loginEnabled } from "@/lib/login";

export interface StandaloneConfig {
  deploymentUrl: string;
  assistantId: string;
  langsmithApiKey?: string;
}

const CONFIG_KEY = "deep-agent-config";

export function getConfig(): StandaloneConfig | null {
  if (typeof window === "undefined") return null;

  // With the login on, only the build's settings apply, so that the access token
  // goes to no other API.
  const stored = loginEnabled ? null : localStorage.getItem(CONFIG_KEY);
  if (stored) {
    try {
      return JSON.parse(stored);
    } catch {
      // fall through to env defaults
    }
  }

  // Fall back to env vars so new users get sensible defaults
  const deploymentUrl = process.env.NEXT_PUBLIC_DEPLOYMENT_URL;
  const assistantId = process.env.NEXT_PUBLIC_ASSISTANT_ID;
  if (deploymentUrl && assistantId) {
    return {
      deploymentUrl,
      assistantId,
      langsmithApiKey: loginEnabled
        ? undefined
        : process.env.NEXT_PUBLIC_LANGSMITH_API_KEY,
    };
  }

  return null;
}

export function saveConfig(config: StandaloneConfig): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
}
