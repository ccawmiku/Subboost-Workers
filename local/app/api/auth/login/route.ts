import { NextResponse } from "next/server";
import { apiError, getStringField, jsonBodyError } from "@local/lib/http";
import { prisma } from "@local/lib/prisma";
import { authenticateLogin, invalidLoginMessage, singleAdminLogin } from "@local/lib/login-credentials";
import { sessionCookieOptions, signSession, SESSION_COOKIE } from "@local/lib/session";
import { enterUnknownLoginQueue } from "@local/lib/login-queue";
import { readLoginBody } from "@local/lib/login-body";
import {
  consumeLocalRateLimit,
  getTrustedClientRateLimitKey,
  hashLocalRateLimitKey,
  localRateLimitResponse,
  resetLocalRateLimit,
} from "@local/lib/rate-limit";

const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export async function POST(request: Request) {
  const clientKey = getTrustedClientRateLimitKey(request);
  if (clientKey) {
    const clientLimit = await consumeLocalRateLimit("auth-login-client", clientKey, {
      limit: 30,
      windowMs: LOGIN_WINDOW_MS,
    });
    if (!clientLimit.allowed) {
      return localRateLimitResponse("Too many login attempts. Try again later.", clientLimit.retryAfterSeconds);
    }
  }

  const read = await readLoginBody(request);
  if (read.kind === "limited") return localRateLimitResponse("Too many login attempts. Try again later.", 1);
  if (read.kind === "timeout") return apiError("Request body timed out.", "BAD_REQUEST", 408);
  if (read.kind === "aborted") return apiError("Request body was interrupted.", "BAD_REQUEST", 400);
  const parsedBody = read.result;
  if (!parsedBody.ok) return jsonBodyError(parsedBody);
  const body = parsedBody.value;

  const username = getStringField(body, "username");
  const password = getStringField(body, "password");
  const totpCode = getStringField(body, "totpCode");
  if ((!singleAdminLogin && !username) || !password) return apiError(invalidLoginMessage, "UNAUTHORIZED", 401);
  const usernameLimitKey = clientKey ? hashLocalRateLimitKey(`${clientKey}:${singleAdminLogin ? "single-admin" : username.toLowerCase()}`) : null;
  if (usernameLimitKey) {
    const usernameLimit = await consumeLocalRateLimit("auth-login-client-username", usernameLimitKey, {
      limit: 8,
      windowMs: LOGIN_WINDOW_MS,
    });
    if (!usernameLimit.allowed) {
      return localRateLimitResponse("Too many login attempts. Try again later.", usernameLimit.retryAfterSeconds);
    }
  }
  const release = clientKey ? null : await enterUnknownLoginQueue(request.signal);
  if (!clientKey && !release) {
    return localRateLimitResponse("Too many login attempts. Try again later.", 10);
  }
  let admin;
  try {
    admin = await authenticateLogin(username, password, totpCode);
  } finally {
    release?.();
  }
  if (!admin) {
    return apiError(invalidLoginMessage, "UNAUTHORIZED", 401);
  }

  if (usernameLimitKey) await resetLocalRateLimit("auth-login-client-username", usernameLimitKey);

  await prisma.localAdmin.update({ where: { id: admin.id }, data: { lastLoginAt: new Date() } });
  const response = NextResponse.json({ success: true, user: { id: admin.id, username: admin.username } });
  response.cookies.set(SESSION_COOKIE, await signSession({ adminId: admin.id, username: admin.username }), sessionCookieOptions());
  return response;
}
