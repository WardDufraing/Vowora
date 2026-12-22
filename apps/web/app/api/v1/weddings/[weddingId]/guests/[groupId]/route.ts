import { guestRequest } from "../../../../../../../lib/guest-service";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ weddingId: string; groupId: string }> };
export async function GET(request: Request, context: Context) {
  return guestRequest(request, await context.params, "read");
}
export async function PATCH(request: Request, context: Context) {
  return guestRequest(request, await context.params, "update");
}
