// Raised when a music service rejects the stored login (signed out, token expired…).
// The runner reports these separately so the user can be told to sign in again.
export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthError";
  }
}
