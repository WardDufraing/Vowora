import { contactRequest } from "../../../../../../../lib/contact-service";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ weddingId: string }> },
) {
  return contactRequest(request, await context.params, "search");
}
