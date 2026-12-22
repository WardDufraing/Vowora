import { guestRequest } from "../../../../../../lib/guest-service";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ weddingId: string }> };
export async function GET(request: Request, context: Context) {
  return guestRequest(request, await context.params, "list");
}
export async function POST(request: Request, context: Context) {
  return guestRequest(request, await context.params, "create");
}
