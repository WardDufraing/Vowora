import { contactRequest } from "../../../../../../../../../lib/contact-service";
export const dynamic = "force-dynamic";
export async function PATCH(
  request: Request,
  context: {
    params: Promise<{ weddingId: string; vendorId: string; contactId: string }>;
  },
) {
  return contactRequest(request, await context.params, "vendorChange");
}
