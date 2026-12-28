/**
 * Supplier Portal — Product Catalog (WS-C).
 * The Supplier Marketplace is NOT operational: this page must not display
 * fabricated products, orders, deliveries, payments or performance data.
 * Authentication and access-control behaviour are unchanged.
 */
export default function SupplierProducts() {
  return (
    <div className="min-h-screen bg-gray-50">
      <div className="bg-amber-50 border-b-2 border-amber-300 px-4 py-3 text-center" role="note">
        <span className="inline-flex items-center gap-2 text-amber-800 font-semibold text-sm">
          <span className="rounded-full bg-amber-200 text-amber-900 text-[10px] font-bold px-2 py-0.5 uppercase tracking-wide">Coming Soon</span>
          The Supplier Marketplace is not yet open. Supplier onboarding, ordering and payments will be available in a future release.
        </span>
      </div>
      <div className="max-w-3xl mx-auto px-4 py-16 text-center">
        <h1 className="text-3xl font-bold text-gray-900 mb-3">Product Catalog</h1>
        <p className="text-lg text-gray-600 mb-2">Coming Soon</p>
        <p className="text-gray-500 max-w-xl mx-auto mb-8">
          This part of the Supplier Marketplace will open when supplier onboarding is available.
        </p>
        <a href="/supplier" className="inline-flex items-center gap-2 bg-imboni-orange text-white px-6 py-3 rounded-xl font-semibold hover:bg-accent-dark transition">
          Back to Supplier Portal
        </a>
      </div>
    </div>
  )
}
