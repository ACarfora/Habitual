// A failure at Hevy or Garmin, carrying a fixed code that is safe to store and show.
// `stopsRun` is false for a failure that only spoils one step (one bad Garmin reply): the
// run records the code and carries on with its other steps.
export class SourceError extends Error {
    constructor(code, stopsRun = true) {
        super(code);
        this.code = code;
        this.stopsRun = stopsRun;
    }
}

// The caller sent something invalid. Answered with a 400.
export class RequestError extends Error {}
