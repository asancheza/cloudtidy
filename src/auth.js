import * as oidc from "openid-client";
import { createHash, randomBytes } from "node:crypto";

const digest = value => createHash("sha256").update(value).digest("hex");
function cookie(req, name) {
  return (req.headers.cookie || "").split(";").map(s => s.trim()).find(s => s.startsWith(`${name}=`))?.slice(name.length + 1);
}
export function organizationRole(claims, config) {
  let membership = claims;
  for (const part of config.orgClaim.split(".")) membership = membership?.[part];
  if (membership !== config.orgValue || typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 512)
    throw new Error("This identity is not a member of the configured organization.");
  return config.admins.includes(claims.sub) ? "admin" : config.reviewers.includes(claims.sub) ? "reviewer" : "viewer";
}
export function createAuth(options, store, client = oidc) {
  let discovery;
  const sessionName = "__Host-cloudtidy";
  const setCookie = (res, name, value, seconds) => res.setHeader("Set-Cookie",
    `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`);
  const getConfig = () => {
    discovery ??= client.discovery(new URL(options.oidc.issuer), options.oidc.clientId,
      options.oidc.clientSecret || undefined).then(config => {
        client.enableNonRepudiationChecks(config);
        return config;
      }).catch(error => { discovery = undefined; throw error; });
    return discovery;
  };
  return {
    identity(req) {
      if (options.mode === "local") return { subject: "local-operator", role: "admin" };
      const token = cookie(req, sessionName);
      if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
      const session = store.get("sessions", digest(token));
      if (!session || session.expires <= Date.now()) return null;
      if (session.issuer !== options.oidc.issuer || session.clientId !== options.oidc.clientId
        || session.organization !== options.oidc.orgValue || session.orgClaim !== options.oidc.orgClaim) return null;
      const role = options.oidc.admins.includes(session.subject) ? "admin"
        : options.oidc.reviewers.includes(session.subject) ? "reviewer" : "viewer";
      return { subject: session.subject, role };
    },
    async start(req, res) {
      store.pruneSessions();
      const config = await getConfig(), state = client.randomState(), nonce = client.randomNonce();
      const verifier = client.randomPKCECodeVerifier(), token = randomBytes(32).toString("hex");
      store.put("sessions", digest(token), { state, nonce, verifier, expires: Date.now() + 600000 }, Date.now() + 600000);
      const url = client.buildAuthorizationUrl(config, {
        redirect_uri: `${new URL(options.publicUrl).origin}/auth/callback`, scope: "openid",
        code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256", state, nonce
      });
      setCookie(res, "__Host-cloudtidy-login", token, 600);
      res.writeHead(302, { Location: url.href }); res.end();
    },
    async callback(req, res) {
      const token = cookie(req, "__Host-cloudtidy-login");
      if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error("Missing login transaction.");
      const transaction = store.get("sessions", digest(token));
      store.removeSession(digest(token));
      if (!transaction?.verifier || transaction.expires <= Date.now()) throw new Error("Login transaction expired.");
      const config = await getConfig();
      const current = new URL(req.url, options.publicUrl);
      if (current.origin !== new URL(options.publicUrl).origin) throw new Error("Invalid callback origin.");
      const result = await client.authorizationCodeGrant(config, current, {
        pkceCodeVerifier: transaction.verifier, expectedNonce: transaction.nonce, expectedState: transaction.state, idTokenExpected: true
      });
      const claims = result.claims();
      organizationRole(claims, options.oidc);
      const expires = Math.min(Date.now() + 8 * 3600000, Number(claims.exp) * 1000);
      if (!Number.isFinite(expires) || expires <= Date.now()) throw new Error("Expired identity token.");
      const session = randomBytes(32).toString("hex");
      store.put("sessions", digest(session), { subject: claims.sub, issuer: options.oidc.issuer,
        clientId: options.oidc.clientId, organization: options.oidc.orgValue, orgClaim: options.oidc.orgClaim, expires }, expires);
      store.audit({ type: "login", actor: claims.sub, events: [], eventCount: 0 });
      res.setHeader("Set-Cookie", [
        `__Host-cloudtidy-login=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
        `${sessionName}=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor((expires - Date.now()) / 1000)}`
      ]);
      res.writeHead(302, { Location: "/" }); res.end();
    },
    logout(req, res) {
      const token = cookie(req, sessionName);
      if (token) store.removeSession(digest(token));
      setCookie(res, sessionName, "", 0);
    }
  };
}
