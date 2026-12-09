import type { Config } from "./config.ts";

const esc = (s: string) => s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Serves mail client auto-configuration for ANY domain, so onboarding a domain needs no server-side change:
 *  - Thunderbird / K-9 / Evolution: /mail/config-v1.1.xml  (autoconfig.<domain> or /.well-known/autoconfig/...)
 *  - Outlook:                       /autodiscover/autodiscover.xml (autodiscover.<domain>)
 */
export function startAutoconfig(cfg: Config): void {
	Bun.serve({
		hostname: "127.0.0.1",
		port: cfg.httpPort,
		async fetch(req) {
			const url = new URL(req.url);
			const p = url.pathname.toLowerCase();

			if (p.endsWith("/config-v1.1.xml")) {
				const email = url.searchParams.get("emailaddress") ?? "";
				const domain = email.split("@")[1] ?? req.headers.get("host")?.replace(/^autoconfig\./, "") ?? cfg.mailHost;
				const xml = `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${esc(domain)}">
    <domain>${esc(domain)}</domain>
    <displayName>${esc(domain)} mail</displayName>
    <displayShortName>${esc(domain)}</displayShortName>
    <incomingServer type="imap">
      <hostname>${esc(cfg.mailHost)}</hostname>
      <port>${cfg.publicImapPort}</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>${esc(cfg.user)}</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>${esc(cfg.mailHost)}</hostname>
      <port>${cfg.publicSmtpPort}</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>${esc(cfg.user)}</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>
`;
				return new Response(xml, { headers: { "content-type": "application/xml" } });
			}

			if (p.endsWith("/autodiscover.xml")) {
				const body = req.method === "POST" ? await req.text() : "";
				const schema = body.match(/<AcceptableResponseSchema>([^<]+)</)?.[1] ?? "http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a";
				const xml = `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="${esc(schema)}">
    <Account>
      <AccountType>email</AccountType>
      <Action>settings</Action>
      <Protocol>
        <Type>IMAP</Type>
        <Server>${esc(cfg.mailHost)}</Server>
        <Port>${cfg.publicImapPort}</Port>
        <LoginName>${esc(cfg.user)}</LoginName>
        <SPA>off</SPA>
        <SSL>on</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>
      <Protocol>
        <Type>SMTP</Type>
        <Server>${esc(cfg.mailHost)}</Server>
        <Port>${cfg.publicSmtpPort}</Port>
        <LoginName>${esc(cfg.user)}</LoginName>
        <SPA>off</SPA>
        <SSL>on</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>
    </Account>
  </Response>
</Autodiscover>
`;
				return new Response(xml, { headers: { "content-type": "text/xml" } });
			}

			if (p === "/healthz") return new Response("ok");
			return new Response("not found", { status: 404 });
		},
	});
	console.log(`[http] autoconfig on 127.0.0.1:${cfg.httpPort}`);
}
