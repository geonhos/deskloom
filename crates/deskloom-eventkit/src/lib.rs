//! What the app uses of the system through the Swift package in `swift/DeskloomEventKit`. One library
//! holds all of it, because two of them would bring the Swift runtime glue twice. Both keep their name
//! from when they also read the calendar of the system, which the app no longer does.

pub mod cloud;
pub mod speech;
