/**
 * Supplier Portal landing (WS-C).
 *
 * The Supplier Marketplace is NOT operational. This page must not imply
 * otherwise: no fabricated revenue, orders, delivery or performance data.
 * Replaced with a clear Coming Soon placeholder. Authentication and access
 * behaviour are unchanged (nothing here performs any operation).
 */
export default function SupplierDashboard() {
  return (
    <div className="min-h-screen bg-gray-50">
      {/* Supplier Marketplace — Coming Soon (not yet operational) */}
      <div className="bg-amber-50 border-b-2 border-amber-300 px-4 py-3 text-center" role="note">
        <span className="inline-flex items-center gap-2 text-amber-800 font-semibold text-sm">
          <span className="rounded-full bg-amber-200 text-amber-900 text-[10px] font-bold px-2 py-0.5 uppercase tracking-wide">
            Coming Soon
          </span>
          The Supplier Marketplace is not yet open. Supplier onboarding, ordering and payments will be available in a future release.
        </span>
      </div>

      <div className="max-w-3xl mx-auto px-4 py-16 text-center">
        <div className="inline-flex items-center justify-center w-20 h-20 bg-imboni-blue rounded-2xl mb-6">
          <span className="text-3xl font-bold text-white">🚚</span>
        </div>
        <h1 className="text-3xl font-bold text-gray-900 mb-3">Supplier Marketplace</h1>
        <p className="text-lg text-gray-600 mb-2">Coming Soon</p>
        <p className="text-gray-500 max-w-xl mx-auto mb-8">
          ImboniServe is preparing a supplier marketplace where hospitality businesses can order
          stock and supplies directly. We will announce when supplier onboarding opens.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <a
            href="/"
            className="inline-flex items-center gap-2 bg-imboni-orange text-white px-6 py-3 rounded-xl font-semibold hover:bg-accent-dark transition"
          >
            Back to ImboniServe
          </a>
          <a
            href="/pricing"
            className="inline-flex items-center gap-2 border-2 border-imboni-blue text-imboni-blue px-6 py-3 rounded-xl font-semibold hover:bg-imboni-light transition"
          >
            See Pricing
          </a>
        </div>
      </div>
    </div>
  )
}