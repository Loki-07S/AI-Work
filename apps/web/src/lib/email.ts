export type SendEmailInput = {
  to: string;
  subject: string;
  text: string;
  html: string;
  devLinkForConsole?: string;
};

export async function sendEmail(input: SendEmailInput): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim() || "AIWork <no-reply@aiwork.local>";

  if (!apiKey) {
    const appUrl = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(appUrl);
    if (process.env.NODE_ENV !== "production" || isLocal) {
      console.info(
        `[aiwork:dev-email] subject="${input.subject}" link=${input.devLinkForConsole ?? "(see body)"}`
      );
      return;
    }
    throw new Error("RESEND_API_KEY is required in production");
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [input.to],
      subject: input.subject,
      text: input.text,
      html: input.html,
    }),
  });

  if (!res.ok) {
    throw new Error(`Email delivery failed (${res.status})`);
  }
}
