/** On-disk Bridge profile, also used to identify queued outgoing labels. */
export interface AccountSpec {
  id: string;
  providerType: "proton-bridge";
  smtpHost: string;
  smtpPort: number;
  imapHost: string;
  imapPort: number;
  username: string;
  password: string;
  bridgeCertPath: string;
  tlsMode?: "starttls" | "ssl";
}
