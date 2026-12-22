export const RAHIMIA_PLAYBOOK = `# Rahimia Group CRM MCP Server (rahimia-mcp :8792)

## Transport & Anti-Ban Rules (CONST-SYNC-02)
- Pure Node 22 HTTP GET transport (zero Playwright / zero headless browser).
- Single-owner localhost coordinator on \`127.0.0.1:8792\` (\`x-rahimia-token\`). Throws loudly when \`role === "none"\`.
- \`concurrency = 1\` FIFO lock, \`4–8s\` human jitter persisted in \`~/.rahimia-mcp/.slot.json\`.
- Zero retries + \`60m\` persistent \`cooldown.json\` on \`429\`, \`403\`, \`500\`, \`502\`, \`503\`, \`504\`, \`520–530\`, or Cloudflare/WAF challenge.

## Mandatory Data-Integrity & Security Guards (R-01..R-10)
- **R-01**: \`LoginVerify.aspx\` GET credentials are built in an isolated helper and strictly scrubbed from logs, errors, and \`cooldown.json\`.
- **R-02**: Primary feed is authenticated \`GET /UMR/GetUmrGroupViewData\` (never unauth \`/api/UmrGroupView\`). \`302\`, HTML, \`{Logout}\`, or \`0\` rows throw \`RahimiaAuthExpiredError\`.
- **R-03**: All \`/Date(ms)/\` timestamps convert in \`Asia/Karachi\` (\`UTC+5\`) to prevent 1-day UTC shift.
- **R-04**: Reads \`DepartureFligntNo\` / \`ArrivalFligntNo\` (and corrected spelling), prefixes numeric flight numbers with \`AirlineID\`, computes \`arrivesNextDay = etaSec < etdSec\`.
- **R-05**: Quarantines rows where \`abs(daySpan - Nights) > 2\` (e.g. \`UP-101570\` 48d vs 20N).
- **R-06**: Converts \`<= 0\` room prices (\`UP-101365\` \`Sharing: 0\`) to \`null\`; selects lead hotel option by lowest positive price; preserves \`*998\` \`TripleRoom\` prices verbatim.
- **R-07**: \`priceBasis: "b2b_net"\`, \`commissionAppliedPkr: 0\`, with \`GET /UMR/GetTotalDiscount/\` canary warning if \`totalDiscount > 0\`.
- **R-08**: \`includesVisa: true\`, \`includesTransport: true\`, \`includesZiyarat: false\`, \`giftedInclusions: []\`, \`mealIncluded: null\`, verbatim sparse baggage or \`null\`.
- **R-09**: Groups by \`GroupOid\` (\`rahimia:UG-*\` / \`rahimia:UP-*\`), attaches \`HotelOid\` as \`vendorHotelRef\`, parses embedded distances, sets \`isShuttle\` ONLY on \`/shuttle/i\`, \`orSimilar\` on \`/\` or \`SIMILER\`/\`SIMILAR\`.
- **R-10**: Clusters \`/TIK/GetTicketGroupViewData\` legs by \`GroupOid\`, skips \`FareOnCall\` / \`AdultFare <= 0\` / expired / inverted dates, maps \`child: null, infant: null\`.
`;
