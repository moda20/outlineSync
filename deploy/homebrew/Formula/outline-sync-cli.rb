# Formula for a personal tap (for example "brew tap-new moda20/tap", then this file lives in
# the tap's Formula/ folder as outline-sync-cli.rb). It installs the built single-file bundle and
# depends on Homebrew's Node, which the bundle's shebang finds on the PATH.
#
# Publishing a new version:
#   1. push a tag v<version>, with package.json and the url below already at that version; the
#      release workflow builds, tests and packages, then creates the GitHub release for the tag
#      with the tarball attached and the new sha256 in the release body
#   2. copy that sha256 into the sha256 line below (brew livecheck picks the version up from the tags)
#
# One-time, during the first release: the workflow pushes the image and then stops while the
# package is still private; its error message gives the click path (Package settings → Danger
# Zone → Change visibility → Public). Re-run the failed jobs once it is public. Also protect the
# v* tags with a repository ruleset, so a release tag can only be pushed by the maintainer.
class OutlineSyncCli < Formula
  desc "Sync Outline documents to local markdown files"
  homepage "https://github.com/moda20/outlineSync"
  url "https://github.com/moda20/outlineSync/releases/download/v0.1.1/outline-sync-cli-v0.1.1.tar.gz"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "MIT"

  livecheck do
    url :stable
    regex(/^v?(\d+(?:\.\d+)+)$/i)
  end

  depends_on "node"

  def install
    libexec.install "dist/index.js"
    libexec.install "dist/package.json"
    (libexec/"menubar").install "dist/menubar/main.swift"
    (libexec/"systemd").install "dist/systemd/outlineSync.service.example"
    (libexec/"examples").install "examples/config.example.yaml", "examples/.env.example"
    bin.install_symlink libexec/"index.js" => "outline-sync"
  end

  def caveats
    <<~EOS
      Example files: #{opt_libexec}/examples
      Copy config.example.yaml to your working folder as config.yaml, and .env.example as .env.
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/outline-sync --version")
  end
end
