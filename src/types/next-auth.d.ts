import NextAuth from 'next-auth'

declare module 'next-auth' {
  interface Session {
    user?: {
      id?: string
      name?: string | null
      email?: string | null
      image?: string | null
      phone?: string | null
      roles?: string[]
      isPlatformAdmin?: boolean
    } | null
  }
}
