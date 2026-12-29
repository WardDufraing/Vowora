import { decisionRequest } from "../../../../../../../lib/decision-service";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ weddingId: string; decisionId: string }> };
export async function GET(request: Request, context: Context) {
  return decisionRequest(request, await context.params, "read");
}
export async function PATCH(request: Request, context: Context) {
  return decisionRequest(request, await context.params, "update");
}
export async function DELETE(request: Request, context: Context) {
  return decisionRequest(request, await context.params, "cancel");
}
