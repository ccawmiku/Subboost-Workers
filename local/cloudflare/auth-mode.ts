export async function authModeFields() {
  return {
    authProvider: "cloudflare-access",
    cloudflareAccess: true,
    logoutUrl: "/cdn-cgi/access/logout",
    singleAdminLogin: true,
    totpEnabled: false,
  };
}
