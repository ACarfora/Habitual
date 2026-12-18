// A failure at Hevy or Garmin, carrying a fixed code that is safe to store and show.
export class SourceError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

// The caller sent something invalid. Answered with a 400.
export class RequestError extends Error {}
