import { decisionRequest } from "../../../../../../../../lib/decision-service";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ weddingId: string; decisionId: string }> };
export async function GET(request: Request, context: Context) {
  return decisionRequest(request, await context.params, "shares");
}
export async function POST(request: Request, context: Context) {
  return decisionRequest(request, await context.params, "share");
}
