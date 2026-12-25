# Issue 11: host Keychain interface, fake and redaction

- A Keychain implementation reports a failure as "denied", "locked" or "unavailable", with no free text. `ProviderKeys` drops the text of any other error, because it could contain a key nobody has seen yet.
- A missing key is `undefined`. An unreadable Keychain is always an error.
- After a failed save or removal the key in memory is dropped, and the next use reads the Keychain again.
- Keys are trimmed. A new key that is blank or has a space or line break inside is refused.
- The redactor cannot forget a key. It learns a key before it is saved and as soon as it is read.
- The redactor hides a key as it is, JSON-escaped once, and JSON-escaped twice. It does not look for other encodings such as base64.
- A key leaves `ProviderKeys` only through `supplierFor`, which is meant for the code that creates the adapters.
