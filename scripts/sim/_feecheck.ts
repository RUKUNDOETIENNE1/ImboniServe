import { calculateConvenienceFee } from '../../src/lib/pricing/fee-calculator'
console.log(JSON.stringify(calculateConvenienceFee(10500, 'MTN_MOBILE_MONEY', true, 0), null, 2))
