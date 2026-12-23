// What the Worker sends the action. The request has no body: the OIDC token
// in the Authorization header is all there is. Types only, shared by both.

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
