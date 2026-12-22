// In-memory TXT records (one isolate). PUT /records?name=<fqdn> body=<txt value>; GET /dns-query?name=&type=TXT.
const records = new Map();
let queries = 0;
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const name = (url.searchParams.get("name") || "").toLowerCase().replace(/\.$/, "");
    if (url.pathname === "/records" && request.method === "PUT") {
      records.set(name, await request.text());
      return new Response("ok");
    }
    if (url.pathname === "/stats") return Response.json({ records: records.size, queries });
    if (url.pathname === "/dns-query") {
      queries++;
      const v = records.get(name);
      const Answer = v === undefined ? [] : [{ name, type: 16, TTL: 60, data: JSON.stringify(v) }];
      return Response.json({ Status: 0, Answer }, { headers: { "content-type": "application/dns-json" } });
    }
    return new Response("not found", { status: 404 });
  },
};
