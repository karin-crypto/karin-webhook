"use strict";

/**
 * Test preload. Replaces the network send inside the Twilio SDK the app loads
 * (twilio 5.13.1) with a recorder.
 *
 * index.js calls twilio(accountSid, authToken).messages.create({ body, from, to }).
 * MessageListInstance.create POSTs To/From/Body to
 * https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages.json
 * via Version.create -> Domain.request -> BaseTwilio.request -> RequestClient.request,
 * and RequestClient.request is what calls axios. Passing httpClient stops at that
 * boundary and records the request the SDK would have sent. Nothing is sent to Twilio.
 *
 * Active only when OTP_SMS_SINK is set, so other test files are unaffected.
 */

const fs = require("fs");
const Module = require("module");

const sink = process.env.OTP_SMS_SINK;
if (sink) {
  const twilioEntry = require.resolve("twilio");
  const realTwilio = require(twilioEntry);

  function capturingTwilio(accountSid, authToken, opts) {
    const httpClient = {
      request(req) {
        const data = req && req.data ? req.data : {};
        fs.appendFileSync(
          sink,
          JSON.stringify({
            method: req && req.method,
            uri: req && req.uri,
            data: {
              To: data.To,
              From: data.From,
              Body: data.Body,
            },
          }) + "\n"
        );
        return Promise.resolve({
          statusCode: 201,
          headers: {},
          body: {
            sid: "SMffffffffffffffffffffffffffffffff",
            status: "queued",
            to: data.To,
            from: data.From,
            body: data.Body,
            account_sid: accountSid,
            direction: "outbound-api",
            api_version: "2010-04-01",
            num_segments: "1",
            num_media: "0",
            price: null,
            price_unit: "USD",
            error_code: null,
            error_message: null,
            uri: "/2010-04-01/Accounts/" + accountSid + "/Messages/SMffffffffffffffffffffffffffffffff.json",
          },
        });
      },
    };
    return realTwilio(accountSid, authToken, Object.assign({}, opts, { httpClient }));
  }

  Object.assign(capturingTwilio, realTwilio);
  Module._cache[twilioEntry].exports = capturingTwilio;
}
