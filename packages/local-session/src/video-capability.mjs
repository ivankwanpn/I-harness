// This lists candidates for the native Responses video tool. Only a provider
// response confirms support for a particular deployment and account.
export function videoCapable(protocol, model) {
  return protocol === 'openai-responses' && /^gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/.test(model)
}
