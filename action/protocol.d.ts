// What the action and the Worker send each other, apart from the OIDC token in
// the Authorization header. Types only, shared by both.

// The request body, only from whatwg/whatwg.org (others send none).
export interface CredentialsRequest {
  hosts: string[];
}

// A successful response.
export interface CredentialsResponse {
  endpoint: string;
  bucket: string;
  prefixes: string[];
  expiresInSeconds: number;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

// A refusal or failure.
export interface ErrorResponse {
  error: string;
}
