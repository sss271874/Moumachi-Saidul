import { handleUpload } from "@vercel/blob/client";
import { verifySupabaseAuth } from "./_auth.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});

    // Verify user auth on browser token generation requests; allow Vercel's upload-completed webhook
    if (body?.type !== "blob.upload-completed") {
      const auth = await verifySupabaseAuth(req);
      if (!auth.ok) {
        return res.status(auth.status).json({ error: auth.error });
      }
    }

    const jsonResponse = await handleUpload({
      body,
      request: req,
      onBeforeGenerateToken: async (pathname) => ({
        allowedContentTypes: [
          "image/jpeg",
          "image/png",
          "image/webp",
          "application/pdf",
          "text/plain"
        ],
        maximumSizeInBytes: 50 * 1024 * 1024,
        addRandomSuffix: true,
        tokenPayload: JSON.stringify({ pathname })
      }),
      onUploadCompleted: async () => {}
    });
    return res.status(200).json(jsonResponse);
  } catch (error) {
    console.error("Blob upload authorization failed:", error);
    return res.status(400).json({ error: error.message || "Upload authorization failed." });
  }
}
