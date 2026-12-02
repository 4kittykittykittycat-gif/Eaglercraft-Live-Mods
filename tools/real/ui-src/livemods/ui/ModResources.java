package livemods.ui;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import net.minecraft.client.Minecraft;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.Identifier;
import net.minecraft.server.packs.PackLocationInfo;
import net.minecraft.server.packs.PackResources;
import net.minecraft.server.packs.PackType;
import net.minecraft.server.packs.metadata.MetadataSectionType;
import net.minecraft.server.packs.repository.PackRepository;
import net.minecraft.server.packs.repository.PackSource;
import net.minecraft.server.packs.resources.IoSupplier;

/**
 * Textures, models, sounds and translations of live mods: one resource pack, on top of the others,
 * serving assets/ files of the saved, enabled mod jars held by the page (nothing is written to disk).
 */
public final class ModResources implements PackResources {
  private final PackLocationInfo location = new PackLocationInfo("livemods", Component.literal("Live Mods"), PackSource.BUILT_IN, Optional.empty());

  /**
   * Java hook, PackRepository.openAllSelected RETURN: the client's list gets the mods' assets on top.
   * PackRepository is shared with the integrated server: this runs through a slot only the client
   * fills, from its first hook (so the very first resource load happens without it; see register).
   */
  public static List<PackResources> addTo(PackRepository repo, List<PackResources> packs) {
    Minecraft mc = Minecraft.getInstance();
    if (mc == null || repo != mc.getResourcePackRepository() || Js.resCount() == 0) return packs;
    List<PackResources> out = new ArrayList<>(packs);
    out.add(new ModResources());
    return out;
  }

  /** Lets the page reload resources (mods with assets changed, or the first load had none of them). */
  static void register() {
    Minecraft mc = Minecraft.getInstance();
    Js.registerReload(() -> mc.execute(() -> mc.reloadResourcePacks()));
  }

  private static IoSupplier<InputStream> open(String path) {
    return () -> new ByteArrayInputStream(Base64.getDecoder().decode(Js.resBase64(path)));
  }

  @Override
  public IoSupplier<InputStream> getRootResource(String... path) {
    return null;
  }

  @Override
  public IoSupplier<InputStream> getResource(PackType type, Identifier id) {
    if (type != PackType.CLIENT_RESOURCES) return null;
    String path = "assets/" + id.getNamespace() + "/" + id.getPath();
    return Js.resHas(path) ? open(path) : null;
  }

  @Override
  public void listResources(PackType type, String namespace, String prefix, PackResources.ResourceOutput output) {
    if (type != PackType.CLIENT_RESOURCES) return;
    String base = "assets/" + namespace + "/";
    String dir = base + prefix + "/";
    int n = Js.resCount();
    for (int i = 0; i < n; i++) {
      String path = Js.resPath(i);
      if (!path.startsWith(dir)) continue;
      Identifier id = Identifier.tryBuild(namespace, path.substring(base.length()));
      if (id != null) output.accept(id, open(path));
    }
  }

  @Override
  public Set<String> getNamespaces(PackType type) {
    Set<String> out = new HashSet<>();
    if (type != PackType.CLIENT_RESOURCES) return out;
    int n = Js.resCount();
    for (int i = 0; i < n; i++) {
      String p = Js.resPath(i);
      int slash = p.indexOf('/', 7);
      if (p.startsWith("assets/") && slash > 7) out.add(p.substring(7, slash));
    }
    return out;
  }

  @Override
  public <T> T getMetadataSection(MetadataSectionType<T> type) {
    return null;
  }

  @Override
  public PackLocationInfo location() {
    return location;
  }

  @Override
  public void close() {}
}
