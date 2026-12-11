import { contactRequest } from "../../../../../../../../lib/contact-service";
export const dynamic = "force-dynamic";
export async function GET(
  request: Request,
  context: { params: Promise<{ weddingId: string; vendorId: string }> },
) {
  return contactRequest(request, await context.params, "vendorRead");
}
