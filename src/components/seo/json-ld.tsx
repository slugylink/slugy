/**
 * Renders a JSON-LD block. Server component: no client JS, no hydration cost.
 *
 * `<` is escaped so a `</script>` inside a string can never terminate the tag
 * early (defensive — all current payloads are static).
 */
export function JsonLd({ data }: { data: unknown }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{
        __html: JSON.stringify(data).replace(/</g, "\\u003c"),
      }}
    />
  );
}
