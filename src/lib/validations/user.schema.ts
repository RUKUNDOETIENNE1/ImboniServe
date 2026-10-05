import { z } from 'zod'

export const createUserSchema = z.object({
  name: z.string().min(1).max(255),
  email: z.string().email(),
  password: z.string().min(8),
  phone: z.string().min(10),
  role: z.enum(['OWNER', 'CASHIER', 'KITCHEN_MANAGER', 'ADMIN']),
  businessId: z.string().cuid().optional(),
  whatsappEnabled: z.boolean().default(false),
  whatsappNumber: z.string().optional(),
})

export const updateUserSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  phone: z.string().min(10).optional(),
  role: z.enum(['OWNER', 'CASHIER', 'KITCHEN_MANAGER', 'ADMIN']).optional(),
  whatsappEnabled: z.boolean().optional(),
  whatsappNumber: z.string().optional(),
  isActive: z.boolean().optional(),
})

export const signupSchema = z.object({
  name: z.string().min(1).max(255),
  email: z.string().email(),
  password: z.string().min(8),
  phone: z.string().min(10),
  businessName: z.string().min(1).max(255),
  city: z.string().default('Kigali'),
  country: z.string().min(2).max(2).default('RW'),
  planCode: z.enum(['STARTER', 'PROFESSIONAL', 'BUSINESS', 'PREMIUM', 'ENTERPRISE']).default('STARTER'),
  businessType: z.enum(['RESTAURANT', 'HOTEL', 'CAFE', 'BAR', 'SUPPLIER']).default('RESTAURANT'),
  latitude: z.number().nullable().optional(),
  longitude: z.number().nullable().optional(),
  // Referral/attribution code entered on the signup form. Without this field
  // zod strips it and the candidate list below always reads undefined —
  // silently dropping form-based referral attribution.
  referralCode: z.string().max(100).optional(),
})

export type CreateUserInput = z.infer<typeof createUserSchema>
export type UpdateUserInput = z.infer<typeof updateUserSchema>
export type SignupInput = z.infer<typeof signupSchema>
