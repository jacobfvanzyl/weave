//! Roles pair the two ends of each machine protocol connection.
use weave_rpc::Role;

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Host;
impl Role for Host {
    type Counterpart = HostClient;
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct HostClient;
impl Role for HostClient {
    type Counterpart = Host;
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Dispatcher;
impl Role for Dispatcher {
    type Counterpart = DispatcherClient;
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct DispatcherClient;
impl Role for DispatcherClient {
    type Counterpart = Dispatcher;
}
