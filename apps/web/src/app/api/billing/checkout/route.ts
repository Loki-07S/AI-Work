import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { z } from "zod";
import { getAppUrl } from "@/lib/env";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import {
  getBillingContextService,
  setOrgStripeCustomerService,
} from "@/services/org.service";

const checkoutSchema = z.object({
  plan: z.enum(["pro", "team"]).default("pro"),
});

export async function POST(req: NextRequest) {
  const res = await resolveTenantContext(req, { allowBearer: false });
  if (!res.ok) return authErrorResponse(res);

  try {
    const body = checkoutSchema.parse(await req.json().catch(() => ({})));
    const info = await getBillingContextService(res.ctx);

    if (!process.env.STRIPE_SECRET_KEY) {
      return NextResponse.json(
        { error: "Stripe not configured (set STRIPE_SECRET_KEY)" },
        { status: 501 }
      );
    }

    const priceId =
      body.plan === "team" ? process.env.STRIPE_PRICE_TEAM : process.env.STRIPE_PRICE_PRO;
    if (!priceId) {
      return NextResponse.json({ error: "Stripe price id missing for plan" }, { status: 501 });
    }

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    let customerId = info.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: info.email,
        metadata: { orgId: res.ctx.orgId, userId: res.ctx.userId },
      });
      customerId = customer.id;
      await setOrgStripeCustomerService(res.ctx, customerId);
    }

    const appUrl = getAppUrl();
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${appUrl}/billing?success=1`,
      cancel_url: `${appUrl}/billing?canceled=1`,
      metadata: { orgId: res.ctx.orgId, plan: body.plan },
    });

    return NextResponse.json({ url: session.url });
  } catch (err) {
    return handleApiError(err);
  }
}
