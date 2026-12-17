#!/bin/sh
set -eu
work=$(mktemp -d "$PWD/.dev-check.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
export HOME="$work" PATH=/opt/rakazo-project/bin:/usr/local/bin:/usr/bin:/bin
git --version
node --version
npm --version
tsx --version
rustc --version
cargo --version
printf '%s\n' 'const answer: number = 42; console.log(answer)' > check.ts
test "$(tsx check.ts)" = 42
printf '%s\n' '[package]' 'name="probe"' 'version="0.1.0"' 'edition="2024"' > Cargo.toml
mkdir src
cat > src/main.rs <<'RUST'
fn double(n: i32) -> i32 { n * 2 }
fn main() { println!("{}", double(21)); }
#[test]
fn check() { assert_eq!(double(21), 42); }
RUST
cargo build --quiet --offline
test "$(./target/debug/probe)" = 42
cat > src/lib.rs <<'RUST'
/// ```
/// assert_eq!(probe::answer(), 42);
/// ```
pub fn answer() -> i32 { 42 }
RUST
cargo test --quiet --offline
