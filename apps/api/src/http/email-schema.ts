/** Maximum encoded JSON request size, independent of character-level limits. */
export const emailBodyLimit=4*1024*1024;
const email = { type: 'string', format: 'email', maxLength: 254 };
const recipients = { type: 'array', items: email, minItems: 1, maxItems: 50, uniqueItems: true };

export const emailSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['from','to','subject','idempotencyKey'],
  anyOf: [{required:['text']}, {required:['html']}],
  properties: {
    from: email, to: recipients, cc: recipients, bcc: recipients, replyTo: email,
    subject: {type:'string', minLength:1, maxLength:255, pattern:'^[^\\r\\n]+$'},
    text: {type:'string', minLength:1, maxLength:100000},
    html: {type:'string', minLength:1, maxLength:500000},
    idempotencyKey: {type:'string', pattern:'^[a-zA-Z0-9._/-]{1,128}$'},
  },
};
