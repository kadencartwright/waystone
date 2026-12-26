export async function callTool(
  send:
    | typeof fetch
    | ((path: string, init: RequestInit) => Promise<Response>) = fetch,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  async function rpc(method: string, params: object, id?: number) {
    const response = await send("/_product/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const session = response.headers.get("mcp-session-id");
    if (session) headers["mcp-session-id"] = session;
    if (!response.ok) throw Error(await response.text());
    if (!id) return;
    const body = (await response.json()) as {
      result?: { isError?: boolean; content?: { text: string }[] };
      error?: { message: string };
    };
    if (body.error || body.result?.isError)
      throw Error(body.error?.message ?? body.result?.content?.[0].text);
    return body.result;
  }
  await rpc(
    "initialize",
    {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "Cadence", version: "1" },
    },
    1,
  );

  await rpc("notifications/initialized", {});
  const result = await rpc(
    "tools/call",
    { name: "CadenceApi_ConversionFunnel_ask", arguments: { input: {} } },
    2,
  );
  return result?.content?.[0].text ?? JSON.stringify(result);
}
