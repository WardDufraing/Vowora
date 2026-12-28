import { decisionRequest } from "../../../../../../lib/decision-service";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ weddingId: string }> };
export async function GET(request: Request, context: Context) {
  return decisionRequest(request, await context.params, "list");
}
export async function POST(request: Request, context: Context) {
  return decisionRequest(request, await context.params, "create");
}
