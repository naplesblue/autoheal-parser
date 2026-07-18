# Security

## SSRF boundary

autoheal-parser fetches URLs it did not choose — article links come from whatever
HTML a monitored site's list page happens to render (L0/L1), and from whatever a
contract's `entryOrigin`/`articleOrigins` allow. Two independent layers of defense
apply to *outbound* requests the library issues on your behalf:

1. **Contract-level allowlisting** (`item_contract.mjs`): every parsed item's URL
   must resolve to an `origin` in the contract's `articleOrigins` array and match
   `articlePathRule`. This is a static shape check — it does not follow redirects
   or inspect the destination host, it only filters which URLs are even considered.

2. **Runtime safe-fetch** (`content_probe.mjs`, `safeFetchFollowRedirects`): any code
   path that actually issues a follow-up HTTP request for an already-allowlisted URL
   (the L1 content probe in `probeReadable`, and the optional summary enrichment in
   `monitor.mjs` when `cfg.enrichSummaries: true`) goes through a shared safety check
   that runs **on every hop**, including redirect targets:
   - only `https:` is allowed (no `http:`, no other schemes);
   - the hostname is rejected if it's an IPv4/IPv6 literal (covers RFC 1918 private
     ranges, loopback, link-local — anything expressed as a bare IP), `localhost`,
     or any `*.local` name;
   - redirects are followed manually (max 3 hops), and the safety check re-runs on
     every new location before it is fetched — a listing page (or a compromised/
     malicious one) cannot use a same-origin-looking URL that 302s into an internal
     address to make this library reach into your private network.

What this **does not** cover:

- DNS rebinding between the safety check and the actual `fetch()` call (there is a
  window between resolving safety-of-hostname and the underlying TCP connection;
  this library relies on the host environment's fetch implementation, it does not
  pin resolved IPs);
- the entry-page fetch in `runMonitor` (`fetchEntry`) — that request goes to
  `contract.entryOrigin`, which is something *you* wrote into the contract, not
  attacker-controlled input, so it is out of scope for this boundary;
- anything downstream of `callLLMFn`/`fetchFn` you inject yourself — if your own
  adapter (e.g. a custom LLM client) makes its own unrelated network calls, that is
  your code's responsibility, not this library's.

If you find a way to make `safeFetchFollowRedirects` (or code that depends on it)
reach a host it should have rejected, that's a real bug — please report it (see
below) rather than opening a public issue with a working exploit.

## Reporting a vulnerability

This is a small open-source project without a dedicated security team. To report a
vulnerability privately, please open a
[GitHub Security Advisory](https://github.com/naplesblue/autoheal-parser/security/advisories/new)
on the repository, or contact the maintainer directly rather than filing a public
issue. Include a minimal repro if possible. There is no fixed SLA, but reports will
be acknowledged and triaged as soon as reasonably possible.
