import type { Metadata } from "next";
import PricingPageClient from "./page-client";
import PricingFaq from "./faq-section";
import PricingDetailContent from "./detail-content";
import { plans } from "@/constants/data/price";
import { JsonLd } from "@/components/seo/json-ld";
import { breadcrumbJsonLd, webPageJsonLd } from "@/lib/seo/json-ld";

export const metadata: Metadata = {
  title: "Pricing — Short Links with Revenue Analytics",
  description:
    "Simple Slugy pricing: free branded short links, Pro with lead tracking, Growth with revenue analytics. Custom domains, QR codes, teams.",
  alternates: { canonical: "/pricing" },
  openGraph: {
    type: "website",
    siteName: "Slugy",
    title: "Pricing — Short Links with Revenue Analytics | Slugy",
    description:
      "Free branded short links, Pro lead tracking, Growth revenue analytics — plus custom domains, QR codes, and teams.",
    url: "/pricing",
    images: [
      {
        url: "https://files.slugy.co/slugy-og.png",
        width: 1200,
        height: 630,
        alt: "Slugy pricing — plans for links, analytics and teams",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Pricing — Short Links with Revenue Analytics | Slugy",
    description:
      "Free branded short links, Pro lead tracking, Growth revenue analytics — plus custom domains, QR codes, and teams.",
    images: ["https://files.slugy.co/slugy-og.png"],
  },
};

const ROOT_DOMAIN = process.env.NEXT_PUBLIC_ROOT_DOMAIN?.trim() || "slugy.co";
const BASE_URL = `https://${ROOT_DOMAIN}`;

// Product + Offer markup built from the same plan constants the UI
// renders, so structured data can never drift from displayed prices.
const productJsonLd = {
  "@context": "https://schema.org",
  "@type": "Product",
  name: "Slugy",
  description:
    "Open-source link management platform: branded short links, analytics, QR codes, link-in-bio, custom domains, and team collaboration.",
  brand: { "@type": "Brand", name: "Slugy" },
  image: ["https://files.slugy.co/slugy-og.png"],
  url: `${BASE_URL}/pricing`,
  offers: plans.map((plan) => ({
    "@type": "Offer",
    name: `Slugy ${plan.name}`,
    priceCurrency: "USD",
    price: plan.monthlyPrice,
    availability: "https://schema.org/InStock",
    url: `${BASE_URL}/pricing`,
  })),
};

export default function PricingPage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(productJsonLd) }}
      />
      <JsonLd
        data={webPageJsonLd({
          path: "/pricing",
          name: "Pricing",
          description:
            "Slugy pricing: free tier plus Pro, Growth and Premium plans with links, tracked clicks, domains and team seats.",
        })}
      />
      <JsonLd
        data={breadcrumbJsonLd([
          { name: "Home", path: "/" },
          { name: "Pricing", path: "/pricing" },
        ])}
      />
      <PricingPageClient />
      <PricingDetailContent />
      <PricingFaq />
    </>
  );
}
