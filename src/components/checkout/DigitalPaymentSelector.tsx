import React from 'react';
import { PaymentMethod } from '@/lib/pricing/fee-config';
import { FeeDisplay } from '@/components/checkout/FeeDisplay';

interface DigitalPaymentSelectorProps {
  subtotal: number;
  value: PaymentMethod;
  onChange: (method: PaymentMethod) => void;
  language?: 'en' | 'rw';
}

export const DigitalPaymentSelector: React.FC<DigitalPaymentSelectorProps> = ({
  subtotal,
  value,
  onChange,
  language = 'en',
}) => {
  // 'WEB' is intentionally absent for launch (G1): it routed to the parked
  // IremboPay provider. It returns when InTouch checkout lands (G3).
  // MTN/Airtel remain selectable — staff record MoMo tender against the
  // business's own merchant line; API-initiated charging is a G3 concern.
  const options: Array<{ id: PaymentMethod; label: string; description: string }> = [
    { id: 'CASH', label: language === 'en' ? 'Cash' : 'Amafaranga (Cash)', description: language === 'en' ? 'No fee' : 'Nta kiguzi' },
    { id: 'MTN_MOBILE_MONEY', label: 'MTN Mobile Money', description: language === 'en' ? 'Pay with MTN MoMo' : 'Ishura ukoresheje MTN MoMo' },
    { id: 'AIRTEL_MONEY', label: 'Airtel Money', description: language === 'en' ? 'Pay with Airtel Money' : 'Ishura ukoresheje Airtel Money' },
  ];

  const selected = value;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {options.map((opt) => (
          <button
            key={opt.id}
            type="button"
            onClick={() => onChange(opt.id)}
            className={`text-left p-4 border rounded-lg hover:bg-gray-50 transition ${
              selected === opt.id ? 'border-blue-500 bg-blue-50' : 'border-gray-200'
            }`}
          >
            <div className="font-medium">{opt.label}</div>
            <div className="text-sm text-gray-600">{opt.description}</div>
          </button>
        ))}
      </div>

      {selected !== 'CASH' && (
        <FeeDisplay subtotal={subtotal} paymentMethod={selected} language={language} />
      )}
    </div>
  );
};

export default DigitalPaymentSelector;
